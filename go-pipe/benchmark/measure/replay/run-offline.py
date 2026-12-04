#!/usr/bin/env python3
"""Local synthetic replay wall diagnostics; Linux only, not gate evidence."""

import argparse
import contextlib
import hashlib
import json
import os
import platform
import re
import selectors
import shutil
import signal
import stat
import statistics
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

CASE = "autoclaw-public-synthetic-offline"
KIND = "persistent-synthetic-replay-not-gate-evidence"
CLOCK_MS = 1796200000000
ORACLE_REF = "15e4e8d74f571d433b42c2b8ce4c128e43235f31"
ORACLE_SCOPE = "in-memory post-P1 Node stream oracle; not quota, DB, policy, HTTP, or timed benchmark evidence"
RAW = {"completion_tokens": 4, "prompt_tokens": 20}
WIRE_USAGE = {"completion_tokens": 4, "prompt_tokens": 2020, "total_tokens": 2024}
SHA = re.compile(r"[0-9a-f]{64}")
MAX_REPLY = 256 << 10
MAX_ELF = 64 << 20
MAX_COUNT = 1000


def require(ok, message):
    if not ok:
        raise ValueError(message)


def integer(value, minimum=0, maximum=2**53 - 1):
    return type(value) is int and minimum <= value <= maximum


def json_bytes(value):
    return json.dumps(
        value,
        ensure_ascii=False,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def unique(pairs):
    result = {}
    for k, v in pairs:
        require(k not in result, "duplicate reply JSON key")
        result[k] = v
    return result


def nonfinite(_value):
    raise ValueError("nonfinite reply JSON number")


def stage(root, name, data):
    with (root / name).open("xb") as out:
        out.write(data)
    return {"file": name, "sha256": sha(data), "bytes": len(data)}


def fixtures(root):
    """Independent literal wire expectation; deliberately not a Node capture."""
    root.mkdir(mode=0o700)
    fixed = {
        "id": "chatcmpl-public-synthetic",
        "object": "chat.completion.chunk",
        "created": CLOCK_MS // 1000,
        "model": "public-synthetic",
    }

    def msg(delta, reason):
        return {
            **fixed,
            "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
        }

    def sse(message):
        return b"data: " + json_bytes(message) + b"\n\n"

    content = sse(msg({"content": "Public synthetic replay 🌱."}, None))
    terminal = sse({**msg({}, "stop"), "usage": RAW})
    done = b"data: [DONE]\n\n"
    upstream = content + terminal + done
    # Split a multibyte codepoint as well as the terminal usage event.
    cut = content.index("🌱".encode()) + 1
    sizes = [cut, len(content) - cut, 13, len(terminal) - 13, len(done)]
    expected_wire = content + sse({**msg({}, "stop"), "usage": WIRE_USAGE}) + done
    request = stage(
        root,
        "request.json",
        json_bytes(
            {
                "model": "public-synthetic",
                "messages": [{"content": "Public synthetic prompt", "role": "user"}],
            }
        ),
    )
    source = stage(root, "input.sse", upstream)
    sidecar = stage(root, "chunks.json", json_bytes(sizes))
    manifest = stage(
        root,
        "manifest.json",
        json_bytes(
            {
                "schemaVersion": 1,
                "cases": [
                    {
                        "id": CASE,
                        "origin": "synthetic",
                        "purpose": "diagnostic",
                        "route": "autoclaw-direct",
                        "usageSource": "reported",
                        "outputTokens": RAW["completion_tokens"],
                        "expectedStatus": 200,
                        "upstreamChunks": len(sizes),
                        "request": request,
                        "upstream": source,
                        "chunks": sidecar,
                    }
                ],
            }
        ),
    )
    wire = stage(root, "synthetic-wire.sse", expected_wire)
    # Go's existing worker validates these compatibility header constants.
    # This synthetic artifact is not sourced from that revision, is explicitly
    # marked below, and lacks all reviewed oracle/regression receipt bindings.
    oracle = stage(
        root,
        "synthetic-oracle.json",
        json_bytes(
            {
                "schemaVersion": 1,
                "sourceRef": ORACLE_REF,
                "scope": ORACLE_SCOPE,
                "captureClockMs": CLOCK_MS,
                "fixtureManifestSha256": manifest["sha256"],
                "syntheticOracleNotNodeCapture": True,
                "cases": [
                    {
                        "caseId": CASE,
                        "status": 200,
                        "contentType": "text/event-stream",
                        "truncations": [False],
                        "rawUsage": RAW,
                        "wire": wire,
                    }
                ],
            }
        ),
    )
    return (
        {
            "fixtureManifestSha256": manifest["sha256"],
            "goldenReportSha256": oracle["sha256"],
            "requestSha256": request["sha256"],
            "upstreamSha256": source["sha256"],
            "chunksSha256": sidecar["sha256"],
            "goldenWireSha256": wire["sha256"],
        },
        sizes,
        wire["bytes"],
    )


def read_executable(path):
    path = path.absolute()
    require(not str(path).startswith("//"), "require a local Linux ELF path")
    st = path.lstat()
    require(
        stat.S_ISREG(st.st_mode) and 64 <= st.st_size <= MAX_ELF,
        "worker must be a bounded regular ELF, not a link",
    )
    with path.open("rb") as src:
        require(
            os.path.samestat(st, os.fstat(src.fileno())),
            "worker source identity changed",
        )
        data = src.read(st.st_size + 1)
    require(len(data) == st.st_size, "worker source size changed")
    # The runner executes only native Linux ELF for the current architecture,
    # not scripts or executable wrappers. A pin is not a trust attestation.
    machines = {"x86_64": 62, "aarch64": 183}
    require(platform.machine() in machines, "supported Linux hosts: amd64 and arm64")
    require(
        data[:7] == b"\x7fELF\x02\x01\x01"
        and data[7] in (0, 3)
        and struct.unpack_from("<H", data, 16)[0] in (2, 3)
        and struct.unpack_from("<H", data, 18)[0] == machines[platform.machine()],
        "expected a native Linux ELF64 worker",
    )
    return data


def clean_env(root, socket_tmp):
    return {
        "HOME": str(root),
        "TMPDIR": str(socket_tmp),
        "LANG": "C",
        "LC_ALL": "C",
        "TZ": "UTC",
        "PATH": os.defpath,
    }


def stage_worker(args, root, socket_tmp):
    executable = root / "pipereplay"
    method = "sha256-pinned-local-elf"
    if args.worker is None:
        go = shutil.which("go")
        require(
            go is not None,
            "Go is not installed; supply a local --worker ELF and --worker-sha256",
        )
        bench = Path(__file__).resolve().parents[2]
        build_env = clean_env(root, socket_tmp)
        build_env.update(
            GOTOOLCHAIN="local",
            GOPROXY="off",
            GOSUMDB="off",
            GOWORK="off",
            GOENV="off",
            CGO_ENABLED="0",
            GOCACHE=str(root / "go-cache"),
            GOMODCACHE=str(root / "go-mod-cache"),
            GOVCS="*:off",
        )
        with subprocess.Popen(
            [
                str(Path(go).resolve()),
                "build",
                "-mod=readonly",
                "-trimpath",
                "-buildvcs=false",
                "-o",
                str(executable),
                "./cmd/pipereplay",
            ],
            cwd=bench,
            env=build_env,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        ) as p:
            try:
                require(p.wait(timeout=180) == 0, "offline Go build failed")
            finally:
                if p.poll() is None:
                    terminate(p)
        data = read_executable(executable)
        method = "offline-local-go-build"
    else:
        data = read_executable(args.worker)
        require(sha(data) == args.worker_sha256, "worker ELF SHA-256 mismatch")
        with executable.open("xb") as dst:
            dst.write(data)
    executable.chmod(0o500)
    return executable, {"method": method, "sha256": sha(data), "bytes": len(data)}


def terminate(p):
    with contextlib.suppress(ProcessLookupError):
        os.killpg(p.pid, signal.SIGTERM)
    try:
        p.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass
    with contextlib.suppress(ProcessLookupError):
        os.killpg(p.pid, signal.SIGKILL)
    p.wait(timeout=5)


class Channel:
    def __init__(self, proc, timeout):
        self.proc = proc
        self.timeout = timeout
        self.seq = 0
        self.r = proc.stdout.fileno()
        self.w = proc.stdin.fileno()
        os.set_blocking(self.r, False)
        os.set_blocking(self.w, False)

    def wait(self, fd, event, deadline):
        with selectors.DefaultSelector() as sel:
            sel.register(fd, event)
            left = deadline - time.monotonic()
            require(left > 0 and sel.select(left), "worker protocol deadline exceeded")

    def get(self, n, deadline):
        data = bytearray()
        while len(data) < n:
            self.wait(self.r, selectors.EVENT_READ, deadline)
            chunk = os.read(self.r, n - len(data))
            require(chunk, "worker closed stdout before reply")
            data.extend(chunk)
        return data

    def reply(self, deadline, op, phase, completed, expected):
        size = int.from_bytes(self.get(4, deadline), "big")
        require(0 < size <= MAX_REPLY, "worker reply length out of bounds")
        reply = json.loads(
            self.get(size, deadline).decode("utf-8"),
            object_pairs_hook=unique,
            parse_constant=nonfinite,
        )
        require(type(reply) is dict, "worker reply must be an object")
        fields = {
            "version": 1,
            "kind": KIND,
            "seq": self.seq,
            "op": op,
            "phase": phase,
            "completed": completed,
            "expected": expected,
        }
        extra = (
            {"binding"} if op == "ready" else {"report"} if op == "replay" else set()
        )
        require(
            set(reply) == set(fields) | extra
            and all(
                type(reply[k]) is type(v) and reply[k] == v for k, v in fields.items()
            ),
            f"invalid {op} acknowledgment",
        )
        return reply

    def exchange(self, op, phase, completed, expected, count=None):
        self.seq += 1
        payload = json_bytes(
            {
                "seq": self.seq,
                "op": op,
                **({"count": count} if count is not None else {}),
            }
        )
        pending = memoryview(len(payload).to_bytes(4, "big") + payload)
        deadline = time.monotonic() + self.timeout
        while pending:
            self.wait(self.w, selectors.EVENT_WRITE, deadline)
            n = os.write(self.w, pending)
            require(n > 0, "short worker command write")
            pending = pending[n:]
        return self.reply(deadline, op, phase, completed, expected)

    def finish(self):
        deadline = time.monotonic() + self.timeout
        self.proc.stdin.close()
        self.wait(self.r, selectors.EVENT_READ, deadline)
        require(not os.read(self.r, 1), "unexpected stdout data after shutdown")
        require(
            self.proc.wait(timeout=max(0.01, deadline - time.monotonic())) == 0,
            "worker did not exit cleanly",
        )


def bound_fields(row, expected, description):
    require(
        type(row) is dict
        and all(
            k in row and type(row[k]) is type(v) and row[k] == v
            for k, v in expected.items()
        ),
        description,
    )


def complete_sizes(calls, segments):
    require(
        type(calls) is list and len(segments) <= len(calls) <= 1024,
        "missing or oversized transfer evidence",
    )
    it = iter(segments)
    left = next(it)
    for n in calls:
        require(integer(n, 1, left), "transfer crosses segment boundary")
        left -= n
        if left == 0:
            left = next(it, 0)
    require(left == 0, "transfer did not complete segments")


def ingress(trace, segments, pin):
    bound_fields(
        trace,
        {"bytes": sum(segments), "sha256": pin, "completeSegments": len(segments)},
        "ingress trace differs from pinned fixture",
    )
    require(type(trace.get("eof")) is bool, "missing ingress EOF observation")
    complete_sizes(trace.get("callSizes"), segments)


def checked_report(
    row, common, segments, wire_bytes, mode, pids, socket_seq, outer_seq
):
    split = mode == "split-uds"
    result_kind = (
        "split-synthetic-replay-not-gate-observation"
        if split
        else "verified-local-replay-worker-not-gate-observation"
    )
    bound_fields(
        row,
        {
            **common,
            "schemaVersion": 1,
            "kind": result_kind,
            "actualSseSha256": common["goldenWireSha256"],
            "actualSseBytes": wire_bytes,
        },
        "replay output or binding differs from expected exact synthetic wire",
    )
    require(
        "jobSha256" not in row and "workerExecutableSha256" not in row,
        "unexpected gate binding in replay report",
    )
    for name in ("sample", "stats", "pipelineReads"):
        require(name in row, f"missing {name}")
    sample, stats = row["sample"], row["stats"]
    bound_fields(
        sample,
        {
            "id": f"seq-{outer_seq}",
            "case": CASE,
            "success": True,
            "semanticMatch": True,
            "status": 200,
            "usageSource": "reported",
            "outputTokens": RAW["completion_tokens"],
            "upstreamChunks": len(segments),
        },
        "invalid replay sample",
    )
    bound_fields(
        stats,
        {"usageSource": "reported", "truncated": False, "terminal": "eof"},
        "invalid replay terminal",
    )
    require(
        set(stats) == {"usageSource", "truncated", "terminal", "rawUsage", "wireUsage"}
        and json_bytes(stats["rawUsage"]) == json_bytes(RAW)
        and json_bytes(stats["wireUsage"]) == json_bytes(WIRE_USAGE),
        "raw or wire token usage differs",
    )
    require(
        integer(sample.get("e2eUs"), 1)
        and integer(sample.get("ttftUs"), 1, sample["e2eUs"]),
        "invalid worker wall timestamps",
    )
    ingress(row["pipelineReads"], segments, common["upstreamSha256"])
    ipc_keys = {"split", "socketIngressWrites", "socketClientReadSizes"}
    require(
        (set(row) & ipc_keys) == (ipc_keys if split else set()),
        "wrong IPC field applicability",
    )
    if split:
        evidence = row["split"]
        bound_fields(
            evidence,
            {"sequence": socket_seq, "processes": pids},
            "split replay reports wrong sequence or process IDs",
        )
        bound_fields(evidence["processes"], pids, "invalid split PID types")
        ingress(row["socketIngressWrites"], segments, common["upstreamSha256"])
        writes = evidence["servingSseWrites"]
        bound_fields(
            writes,
            {"bytes": wire_bytes, "sha256": common["goldenWireSha256"]},
            "serving and client SSE bytes differ",
        )
        complete_sizes(writes.get("callSizes"), [wire_bytes])
        complete_sizes(row["socketClientReadSizes"], [wire_bytes])
    return sample


def run_mode(root, socket_tmp, executable, args, mode, hashes, segments, wire_bytes):
    split = mode == "split-uds"
    common = {
        **hashes,
        "case": CASE,
        "mode": "uds" if split else "pure",
        "transport": "af-unix" if split else "in-process",
        "coalesceUs": args.coalesce_us,
    }
    art = root / "fixture"
    argv = [
        str(executable),
        "-worker",
        "-mode",
        common["mode"],
        "-coalesce",
        f"{args.coalesce_us}us",
        "-manifest",
        str(art / "manifest.json"),
        "-manifest-sha256",
        hashes["fixtureManifestSha256"],
        "-golden",
        str(art / "synthetic-oracle.json"),
        "-golden-sha256",
        hashes["goldenReportSha256"],
        "-case",
        CASE,
    ]
    if split:
        argv.append("-split-pid")
    # Fixed worker sends only tiny failure messages; keep stderr off the
    # response channel and bounded by the private run + operation deadlines.
    with (
        (root / f"{mode}.stderr").open("xb") as stderr,
        subprocess.Popen(
            argv,
            cwd=root,
            env=clean_env(root, socket_tmp),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=stderr,
            bufsize=0,
            start_new_session=True,
        ) as proc,
    ):
        finished = False
        try:
            channel = Channel(proc, args.timeout)
            ready = channel.reply(
                time.monotonic() + args.timeout, "ready", "ready", 0, 0
            )["binding"]
            bound_fields(ready, common, "invalid worker ready binding")
            require(
                set(ready) == set(common) | ({"processes"} if split else set()),
                "unexpected worker ready data",
            )
            pids = {"clientPid": proc.pid, "servingPid": proc.pid}
            if split:
                pids = ready["processes"]
                require(
                    type(pids) is dict
                    and set(pids) == {"clientPid", "servingPid"}
                    and type(pids["clientPid"]) is int
                    and pids["clientPid"] == proc.pid
                    and integer(pids["servingPid"], 2)
                    and pids["servingPid"] not in (os.getpid(), proc.pid),
                    "split worker did not bind distinct child PID",
                )
                # On Linux confirm the still-live child belongs to the isolated
                # process group created for this worker. No cgroup reads/writes.
                require(
                    os.getpgid(pids["servingPid"]) == proc.pid,
                    "serving PID is not in worker process group",
                )
            samples = []
            socket_seq = 0
            for phase, count in (("warmup", args.warmup), ("measure", args.requests)):
                channel.exchange(phase + "-start", phase, 0, count, count)
                for i in range(1, count + 1):
                    socket_seq += 1
                    start = time.monotonic_ns()
                    report = channel.exchange("replay", phase, i, count)["report"]
                    wall_us = (time.monotonic_ns() - start) // 1000
                    sample = checked_report(
                        report,
                        common,
                        segments,
                        wire_bytes,
                        mode,
                        pids,
                        socket_seq,
                        channel.seq,
                    )
                    if phase == "measure":
                        samples.append(
                            {
                                "sequence": socket_seq,
                                "controllerCommandUs": wall_us,
                                "report": report,
                                "workerE2eUs": sample["e2eUs"],
                                "workerTTFTUs": sample["ttftUs"],
                            }
                        )
                channel.exchange(phase + "-drain", phase + "-drained", count, count)
            channel.exchange("shutdown", "closed", args.requests, args.requests)
            channel.finish()
            if split:
                try:
                    os.getpgid(pids["servingPid"])
                except ProcessLookupError:
                    pass
                else:
                    raise ValueError("split serving PID remained live after shutdown")
            finished = True
        finally:
            if not finished:
                terminate(proc)
    return {
        "processes": pids,
        "count": len(samples),
        "medianWorkerE2eUs": statistics.median(s["workerE2eUs"] for s in samples),
        "medianWorkerTTFTUs": statistics.median(s["workerTTFTUs"] for s in samples),
        "medianControllerCommandUs": statistics.median(
            s["controllerCommandUs"] for s in samples
        ),
        "samples": samples,
    }


def positive(lo, hi):
    def parse(value):
        n = int(value)
        if not lo <= n <= hi:
            raise argparse.ArgumentTypeError(f"expected integer in [{lo}, {hi}]")
        return n

    return parse


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output", required=True, type=Path, help="new private run directory"
    )
    parser.add_argument(
        "--worker",
        type=Path,
        help="trusted local prebuilt native ELF (otherwise offline Go build)",
    )
    parser.add_argument("--worker-sha256", help="required exact SHA-256 for --worker")
    parser.add_argument("--warmup", type=positive(1, MAX_COUNT), default=4)
    parser.add_argument("--requests", type=positive(1, MAX_COUNT), default=20)
    parser.add_argument("--coalesce-us", type=positive(0, 3000), default=0)
    parser.add_argument(
        "--timeout",
        type=positive(2, 60),
        default=12,
        help="seconds per protocol operation",
    )
    args = parser.parse_args(argv)
    try:
        require(
            sys.platform == "linux", "offline runner requires native Linux or WSL Linux"
        )
        require(
            (args.worker is None and args.worker_sha256 is None)
            or (
                args.worker is not None
                and isinstance(args.worker_sha256, str)
                and SHA.fullmatch(args.worker_sha256)
            ),
            "supply --worker and exact lowercase --worker-sha256 together",
        )
        root = args.output.absolute()
        require(not str(root).startswith("//"), "require a local private output path")
        with tempfile.TemporaryDirectory(prefix="pr-offline-", dir="/tmp") as tmp:
            socket_tmp = Path(tmp)
            previous = os.umask(0o077)
            try:
                root.mkdir(mode=0o700)
                root = root.resolve(strict=True)
                info = root.stat()
                require(
                    info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700,
                    "output filesystem must enforce private 0700 directory permissions",
                )
                hashes, segments, wire_bytes = fixtures(root / "fixture")
                worker, provenance = stage_worker(args, root, socket_tmp)
                results = {
                    mode: run_mode(
                        root,
                        socket_tmp,
                        worker,
                        args,
                        mode,
                        hashes,
                        segments,
                        wire_bytes,
                    )
                    for mode in ("pure", "split-uds")
                }
                summary = {
                    "schemaVersion": 1,
                    "kind": "offline-public-synthetic-wall-diagnostics-not-gate-evidence",
                    "oracle": "independent-synthetic-wire-expectation-not-node-capture",
                    "worker": provenance,
                    "fixture": {**hashes, "case": CASE},
                    "config": {
                        "warmup": args.warmup,
                        "requests": args.requests,
                        "coalesceUs": args.coalesce_us,
                    },
                    "results": results,
                }
                pending = root / "wall-diagnostics.tmp"
                with pending.open("xb") as out:
                    out.write(json_bytes(summary) + b"\n")
                pending.replace(root / "wall-diagnostics.json")
            finally:
                os.umask(previous)
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        RecursionError,
        subprocess.SubprocessError,
        KeyboardInterrupt,
    ) as exc:
        print(f"offline replay refused: {exc}", file=sys.stderr)
        return 2
    print(root / "wall-diagnostics.json")
    return 0


def stop_run(_signum, _frame):
    raise KeyboardInterrupt("terminated")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop_run)
    raise SystemExit(main())
