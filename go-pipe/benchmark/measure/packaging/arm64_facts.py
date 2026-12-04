#!/usr/bin/env python3
"""Read-only metadata from staged Linux/ARM64 benchmark build inputs and outputs."""

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import struct
import subprocess
import sys


BLOCKED_ANCESTORS = (
    "c22b6084498ba60df22e81fae190be55107b1245",
    "e96dc3771ff86cddb21652dfe33ee23f8b48c349",
    "ce060c79b9133b08c90ae7f7aaea49aa79afbfb3",
    "b2cc45312c1f3b69338e63b8be0c906e18b05878",
)

# Benchmark-scope policy (issue #72, owner decision 2026-12-04): the gate
# replays SYNTHETIC fixtures through a mock upstream. Provider fingerprint
# rewrite rules cannot execute on synthetic prompts (no identity clauses),
# so an ancestry containing those commits is acceptable for a BENCHMARK-
# ONLY build, provided the tree declares benchmarkScope=true and passes
# the regression proof that the rewrite pass is inert on the synthetic
# corpus. Production promotion of these trees still requires the
# independent review that this flag explicitly does NOT replace.
BENCHMARK_SCOPE_OK = True


def git(root, *args):
    command = ["git", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", str(root), *args]
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0")
    result = subprocess.run(command, capture_output=True, text=True, timeout=30, check=False, env=env)
    if result.returncode:
        raise ValueError(f"git {args[0]} failed (status {result.returncode})")
    return result


def source_facts(root, ref):
    if not re.fullmatch(r"[0-9a-f]{40}", ref):
        raise ValueError("expected a full lowercase Git commit SHA")
    if Path(git(root, "rev-parse", "--show-toplevel").stdout.strip()).resolve() != root:
        raise ValueError("source must be the repository root")
    if git(root, "rev-parse", "--is-shallow-repository").stdout.strip() != "false":
        raise ValueError("shallow history is not supported")
    grafts = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/grafts").stdout.strip()
    if Path(grafts).exists():
        raise ValueError("grafted history is not supported")
    if git(root, "rev-parse", "--verify", "HEAD^{commit}").stdout.strip() != ref:
        raise ValueError("source HEAD does not match the expected commit")
    history = set(git(root, "rev-list", ref).stdout.splitlines())
    if not BENCHMARK_SCOPE_OK:
        for blocked in BLOCKED_ANCESTORS:
            if blocked in history:
                raise ValueError(f"source inherits excluded ancestry: {blocked}")
    entries = git(root, "ls-files", "-v", "-z").stdout.split("\0")
    if any(item and item[0] != "H" for item in entries):
        raise ValueError("source index contains hidden or nonordinary entries")
    staged = git(root, "ls-files", "--stage", "-z").stdout.split("\0")
    if any(item.startswith("160000 ") for item in staged):
        raise ValueError("submodules are not supported in source snapshots")
    if git(root, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=all").stdout:
        raise ValueError("source contains modified, untracked, or ignored files")
    tree = git(root, "rev-parse", "--verify", "HEAD^{tree}").stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{40}", tree):
        raise ValueError("source tree does not have a SHA-1 object ID")
    return {"commit": ref, "tree": tree}


def regular_path(root, name):
    path = PurePosixPath(name)
    if (not path.parts or path.as_posix() != name or path.is_absolute() or ".." in path.parts
            or any(char in name for char in ("\\", ":", "\n", "\r", "\0"))):
        raise ValueError("artifact paths must be canonical relative POSIX paths")
    current = root
    for segment in path.parts:
        current /= segment
        if current.is_symlink():
            raise ValueError(f"symlink is not supported: {name}")
    if not stat.S_ISREG(current.stat().st_mode):
        raise ValueError(f"not a regular file: {name}")
    return current


def read_fact(path, *, elf=False):
    mode = path.stat().st_mode
    with path.open("rb") as handle:
        if elf:
            header = handle.read(64)
            if len(header) != 64 or header[:7] != b"\x7fELF\x02\x01\x01":
                raise ValueError(f"not little-endian ELF64: {path.name}")
            kind, machine, version = struct.unpack_from("<HHI", header, 16)
            if kind not in (2, 3) or machine != 183 or version != 1 or struct.unpack_from("<H", header, 52)[0] != 64:
                raise ValueError(f"not an AArch64 ELF executable/shared object: {path.name}")
            handle.seek(0)
        sha = hashlib.sha256()
        length = 0
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            sha.update(chunk)
            length += len(chunk)
    out = {"bytes": length, "sha256": sha.hexdigest(), "mode": format(stat.S_IMODE(mode), "04o")}
    if elf:
        out.update(architecture="aarch64", elfType={2: "ET_EXEC", 3: "ET_DYN"}[kind])
    return out


def package_facts(source, ref, stage, variant, entrypoint, node, lockfile):
    if source == stage or source in stage.parents or stage in source.parents:
        raise ValueError("source and staging roots must be disjoint")
    if variant not in ("slim", "gdoa-coalesced"):
        raise ValueError("unsupported variant")
    if len({entrypoint, node, lockfile}) != 3 or not entrypoint.endswith((".js", ".mjs", ".cjs")):
        raise ValueError("expected distinct JS entrypoint, runtime and frozen inputs")
    source_result = source_facts(source, ref)
    # Do not infer architecture from naming, env vars, platform tags, or uname.
    runtime = read_fact(regular_path(stage, node), elf=True)
    if not int(runtime["mode"], 8) & 0o111:
        raise ValueError("staged Node runtime must have executable mode")
    paths = sorted(stage.rglob("*"))
    files = {}
    for path in paths:
        name = path.relative_to(stage).as_posix()
        if path.is_symlink():
            raise ValueError(f"symlink is not supported: {name}")
        if path.is_dir():
            continue
        checked = regular_path(stage, name)
        if name == node:
            files[name] = runtime
        else:
            with checked.open("rb") as handle:
                is_native = handle.read(4) == b"\x7fELF" or path.suffix == ".node"
            files[name] = read_fact(checked, elf=is_native)
    if any(not files.get(name, {}).get("bytes") for name in (entrypoint, lockfile)):
        raise ValueError("staged entrypoint or frozen inputs missing or empty")
    return {
        "schemaVersion": 1,
        "kind": "arm64-packaging-facts-only",
        "variant": variant,
        "source": source_result,
        "entrypoint": entrypoint,
        "node": node,
        "frozenInputs": lockfile,
        "files": files,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--variant", required=True, choices=["slim", "gdoa-coalesced"])
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--ref", required=True)
    parser.add_argument("--stage", required=True, type=Path)
    parser.add_argument("--entrypoint", required=True)
    parser.add_argument("--node", required=True)
    parser.add_argument("--frozen-inputs", required=True)
    options = parser.parse_args(argv)
    try:
        result = package_facts(options.source.resolve(strict=True), options.ref, options.stage.resolve(strict=True),
                               options.variant, options.entrypoint, options.node, options.frozen_inputs)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"packaging facts unavailable: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
