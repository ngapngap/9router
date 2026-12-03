#!/usr/bin/python3 -I
"""Opt-in #72 driver for a separately reviewed, pinned local supervisor."""

import argparse
import hashlib
import json
import os
import secrets
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import gate

ROLES = {"slim": {"node"}, "gdoa-coalesced": {"node"}, "go-uds": {"go", "node"}}
SAFETY = {
    "disposable": True,
    "externalEgressDisabled": True,
    "noRealCredentialsOrProductionState": True,
    "readOnlyApprovedInputs": True,
    "privateProcessAndFilesystemContainment": True,
    "outsideCleanupArmed": True,
    "preconfiguredCgroupPlacement": True,
    "authorizedFixtureTransport": True,
    "instrumentationReviewed": True,
}


def require_fields(obj, fields, label):
    gate.require(isinstance(obj, dict) and set(obj) == set(fields), label)


def same_json(left, right):
    return json.dumps(left, sort_keys=True, allow_nan=False) == json.dumps(
        right, sort_keys=True, allow_nan=False
    )


def native(path):
    with path.open("rb") as stream:
        gate.require(
            stream.read(4) == b"\x7fELF",
            "approved supervisor must be a native ELF executable",
        )
    gate.require(os.access(path, os.X_OK), "approved supervisor is not executable")
    return path


def preflight(args):
    gate.require(sys.platform == "linux", "adapter requires approved Linux sandbox")
    gate.require(
        os.getsid(0) == os.getpgrp() == os.getpid(),
        "gate must own the private adapter process group",
    )
    plan_path, job_path, run_dir = (
        Path(x).resolve(strict=True) for x in (args.plan, args.job, args.evidence)
    )
    root = plan_path.parent
    gate.require(
        root != run_dir and root not in run_dir.parents and run_dir not in root.parents,
        "approved inputs and evidence must be in separate trees",
    )
    gate.require(
        job_path == run_dir / "job.json"
        and Path.cwd() == run_dir
        and run_dir.stat().st_uid == os.geteuid()
        and not run_dir.stat().st_mode & 0o077
        and {p.name for p in run_dir.iterdir()}
        == {"job.json", "stdout.log", "stderr.log"},
        "expected an unused private gate-created job directory",
    )
    plan_hash = gate.sha_file(plan_path)
    plan, cases, rounds, seed = gate.load_plan(plan_path)
    job = gate.read_json(job_path)
    gate.require(
        any(
            same_json(job, candidate)
            for candidate in gate.jobs(plan, cases, rounds, seed, plan_hash)
        ),
        "job is not the exact deterministic plan job",
    )
    gate.require(
        run_dir == gate.evidence_path(run_dir.parent, job), "wrong job evidence path"
    )
    approval = gate.read_json(gate.contained(root, plan["localApprovalFile"]))
    gate.require(
        type(approval["schemaVersion"]) is int
        and approval["schemaVersion"] == 1
        and approval["planSha256"] == plan_hash
        and isinstance(approval["reviewer"], str)
        and approval["reviewer"].strip()
        and all(
            approval[x] is True
            for x in (
                "approvedForLocalExecution",
                "noProductionOrExternalNetwork",
                "sandboxEgressDisabled",
            )
        ),
        "exact plan is not approved for isolated local execution",
    )
    gate.require(
        job["variant"] in ROLES,
        "no approved response-replay lifecycle; refusing HTTP substitution",
    )
    adapter = plan["adapters"][job["variant"]]
    gate.require(
        adapter["args"] == ["--config", args.config],
        "adapter argv differs from approved plan",
    )
    gate.require(
        gate.artifact(root, adapter["executable"]) == Path(__file__).resolve(),
        "wrong adapter executable",
    )
    configs = plan["adapterRuntimeConfigs"]
    cfg_descriptor = configs[job["variant"]]
    gate.require(
        cfg_descriptor["file"] == args.config,
        "runtime configuration is not plan-pinned",
    )
    cfg_path = gate.artifact(root, cfg_descriptor)
    cfg = gate.read_json(cfg_path)
    require_fields(
        cfg,
        {
            "schemaVersion",
            "variant",
            "ref",
            "supervisor",
            "workers",
            "cgroup",
            "modules",
        },
        "unsupported runtime config",
    )
    gate.require(
        type(cfg["schemaVersion"]) is int
        and cfg["schemaVersion"] == 1
        and cfg["variant"] == job["variant"]
        and cfg["ref"] == job["ref"],
        "unbound runtime build",
    )
    # The approval file is deliberately separate from the plan; it binds the exact
    # reviewed runtime and egress policy, rather than asserting isolation in code.
    gate.receipt(
        root,
        approval["adapterSandboxReceipts"][job["variant"]],
        {
            "kind": "reviewed-local-adapter-sandbox",
            "planSha256": plan_hash,
            "configSha256": cfg_descriptor["sha256"],
            "variant": job["variant"],
            **SAFETY,
        },
    )
    cgroup = Path(cfg["cgroup"])
    cgroot = Path("/sys/fs/cgroup")
    gate.require(
        cgroup.is_absolute()
        and cgroup == cgroup.resolve(strict=True)
        and cgroot in cgroup.parents
        and cgroup.is_dir(),
        "expected preconfigured cgroup v2 leaf",
    )
    gate.require(
        not (cgroup / "cgroup.procs").read_text(encoding="ascii").strip(),
        "serving leaf must start empty",
    )
    supervisor = native(gate.artifact(root, cfg["supervisor"]))
    require_fields(cfg["workers"], ROLES[job["variant"]], "wrong approved worker roles")
    for role, worker in cfg["workers"].items():
        require_fields(
            worker, {"executable", "buildReceipt"}, "incomplete worker build pins"
        )
        native(gate.artifact(root, worker["executable"]))
        gate.receipt(
            root,
            worker["buildReceipt"],
            {
                "kind": "reviewed-local-adapter-build",
                "variant": job["variant"],
                "ref": job["ref"],
                "role": role,
                "executableSha256": worker["executable"]["sha256"],
                "buildAndEntrypointVerified": True,
            },
        )
    module_paths = {
        name: HERE.parent / name
        for name in ("gate.py", "golden_evidence.py", "runtime_evidence.py")
    }
    module_paths.update({name: HERE / name for name in ("client.py", "evidence.py")})
    require_fields(cfg["modules"], module_paths, "incomplete companion source pins")
    for name, path in module_paths.items():
        gate.require(
            gate.artifact(root, cfg["modules"][name]) == path,
            "unbound companion source",
        )
    gate.require(
        gate.sha_file(plan_path) == plan_hash
        and same_json(gate.read_json(job_path), job),
        "approved plan or job changed during preflight",
    )
    return (
        plan_path,
        job_path,
        run_dir,
        plan,
        cases,
        job,
        cgroup,
        supervisor,
        cfg_path,
        cfg,
    )


def read_runtime_json(path, *, limit, sha256=None, declared_bytes=None):
    # Open the validated path directly, refusing a symlink or blocking FIFO.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        gate.require(
            stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit,
            "unsupported runtime artifact type or size",
        )
        raw = stream.read(info.st_size + 1)
    gate.require(len(raw) == info.st_size, "runtime artifact size changed")
    if declared_bytes is not None:
        gate.require(
            len(raw) == gate.integer(declared_bytes, "invalid byte count"),
            "runtime artifact byte count mismatch",
        )
    if sha256 is not None:
        gate.require(
            hashlib.sha256(raw).hexdigest()
            == gate.digest(sha256, "invalid runtime digest"),
            "runtime artifact hash mismatch",
        )
    return gate.decode_json(raw.decode("utf-8"))


def read_timing_witness(run_dir, descriptor):
    digest = gate.digest(descriptor["sha256"], "invalid runtime digest")
    declared = (
        gate.integer(descriptor["bytes"], "invalid byte count")
        if "bytes" in descriptor
        else None
    )
    return read_runtime_json(
        gate.contained(run_dir, descriptor["file"]),
        limit=64 * 1024 * 1024,
        sha256=digest,
        declared_bytes=declared,
    )


def write_json(path, obj):
    """Publish once, atomically, on the private evidence filesystem."""
    pending = path.with_name(f".{path.name}.{secrets.token_hex(12)}.tmp")
    try:
        with pending.open("x", encoding="utf-8") as stream:
            json.dump(obj, stream, allow_nan=False, indent=2)
            stream.write("\n")
        os.link(pending, path)
    finally:
        pending.unlink(missing_ok=True)


class Supervisor:
    """Reviewed local child protocol; gate owns the outer session and kill fallback."""

    def __init__(self, program, config, plan, job, run_dir, deadline):
        self.job = job
        self.deadline = deadline
        self.sequence = 0
        self.proc = None
        self.run_dir = run_dir
        self.channel = run_dir / "supervisor-control"
        self.channel.mkdir(mode=0o700)
        self.argv = [
            str(program),
            "--config",
            str(config),
            "--plan",
            str(plan),
            "--job",
            str(run_dir / "job.json"),
            "--evidence",
            str(run_dir),
            "--control",
            str(self.channel),
        ]

    def start(self):
        env = {
            "LC_ALL": "C",
            "TZ": "UTC",
            "HOME": str(self.run_dir),
            "TMPDIR": str(self.run_dir),
        }
        with (
            (self.run_dir / "supervisor.stdout.log").open("xb") as out,
            (self.run_dir / "supervisor.stderr.log").open("xb") as err,
        ):
            self.proc = subprocess.Popen(
                self.argv,
                cwd=self.run_dir,
                env=env,
                shell=False,
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=err,
            )

    def remaining(self):
        remaining = self.deadline - time.monotonic()
        gate.require(remaining > 0, "adapter lifecycle timed out")
        return remaining

    def call(self, operation, **payload):
        self.sequence += 1
        prefix = f"{self.sequence:02}"
        request = self.channel / (prefix + ".request.json")
        response = self.channel / (prefix + ".response.json")
        write_json(
            request,
            {
                "schemaVersion": 1,
                "sequence": self.sequence,
                "job": self.job,
                "operation": operation,
                "payload": payload,
            },
        )
        while not response.exists():
            gate.require(
                self.proc.poll() is None, "supervisor exited without protocol response"
            )
            time.sleep(min(0.01, self.remaining()))
        self.remaining()
        obj = read_runtime_json(response, limit=4 * 1024 * 1024)
        require_fields(
            obj,
            {"schemaVersion", "sequence", "job", "operation", "payload"},
            "invalid supervisor response",
        )
        gate.require(
            type(obj["schemaVersion"]) is int
            and obj["schemaVersion"] == 1
            and type(obj["sequence"]) is int
            and obj["sequence"] == self.sequence
            and same_json(obj["job"], self.job)
            and obj["operation"] == operation,
            "unbound supervisor response",
        )
        return obj["payload"]

    def shutdown(self):
        require_fields(self.call("shutdown"), (), "invalid shutdown acknowledgement")
        gate.require(
            self.proc.wait(timeout=self.remaining()) == 0, "supervisor shutdown failed"
        )

    def close(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=0.25)


def check_roster(payload, config, supervisor):
    require_fields(
        payload, {"port", "workers", "excludedPids"}, "incomplete ready roster"
    )
    port = gate.integer(payload["port"], "invalid private IPv4 loopback port", 1024)
    gate.require(port <= 65535, "invalid private IPv4 loopback port")
    require_fields(payload["workers"], config["workers"], "wrong serving roster")
    supervisor_pid = supervisor.proc.pid
    driver_pid = os.getpid()
    extras = payload["excludedPids"]
    gate.require(isinstance(extras, list), "invalid non-serving roster")
    excluded = {driver_pid, supervisor_pid}
    workers = {}
    for role, pid in payload["workers"].items():
        gate.integer(pid, "invalid serving PID", 2)
        gate.require(pid not in excluded and pid not in workers, "PID roster overlaps")
        gate.require(
            os.getsid(pid) == os.getsid(0) and os.getpgid(pid) == os.getpgrp(),
            "serving worker escaped gate group",
        )
        workers[pid] = (role, config["workers"][role]["executable"]["sha256"])
    for pid in extras:
        gate.integer(pid, "invalid non-serving PID", 2)
        gate.require(pid not in excluded and pid not in workers, "PID roster overlaps")
        gate.require(
            os.getsid(pid) == os.getsid(0) and os.getpgid(pid) == os.getpgrp(),
            "non-serving worker escaped gate group",
        )
        excluded.add(pid)
    return port, workers, excluded


def lifecycle(client, supervisor, make_collector, run_dir, job, config):
    """Return only a validated observation from a fully drained and stopped job."""
    collector = None
    schedules = {phase: client.schedule(phase) for phase in ("warmup", "measured")}
    token = "benchmark-fixture-" + secrets.token_hex(16)
    try:
        supervisor.start()
        ready = supervisor.call("setup", schedules=schedules, syntheticToken=token)
        port, workers, excluded = check_roster(ready, config, supervisor)
        collector = make_collector(workers, excluded)
        warmup = client.run_phase(
            port, token, phase="warmup", job_timeout_seconds=supervisor.remaining()
        )
        require_fields(
            supervisor.call("drain", phase="warmup"), (), "warmup drain failed"
        )
        warmup_drained = time.monotonic_ns()
        gate.require(
            len(warmup) == job["warmupRequests"] == len(schedules["warmup"]),
            "incomplete warmup",
        )
        start = collector.begin()
        require_fields(
            supervisor.call("begin-measured", startNs=start),
            (),
            "instrumentation did not start",
        )
        measured_start = time.monotonic_ns()
        measured = client.run_phase(
            port, token, phase="measured", job_timeout_seconds=supervisor.remaining()
        )
        require_fields(
            supervisor.call("drain", phase="measured"), (), "measured drain failed"
        )
        measured_drained = time.monotonic_ns()
        require_fields(
            supervisor.call("end-measured", measuredDrainedNs=measured_drained),
            (),
            "instrumentation did not stop",
        )
        end = collector.end()
        timestamps = {
            "warmupDrainedNs": warmup_drained,
            "measuredStartNs": measured_start,
            "measuredDrainedNs": measured_drained,
        }
        result = supervisor.call("collect", startNs=start, endNs=end, **timestamps)
        require_fields(
            result,
            {
                "observedProfile",
                "witnesses",
                "metrics",
                "isolation",
                "mockWrites",
                "upstreamReads",
            },
            "approved runtime instrumentation missing",
        )
        attestation = read_timing_witness(run_dir, result["isolation"])
        gate.require(
            all(
                type(attestation.get(k)) is int and attestation[k] == v
                for k, v in timestamps.items()
            ),
            "attestation does not bind observed drain/window",
        )
        raw_metrics = read_timing_witness(run_dir, result["metrics"])
        gate.require(
            start
            <= raw_metrics["startNs"]
            <= measured_start
            < measured_drained
            <= raw_metrics["endNs"]
            <= end,
            "worker instrumentation did not enclose measured traffic and drain",
        )
        samples = client.finish(
            run_dir,
            measured,
            result["mockWrites"],
            result["witnesses"]["durableAccounting"],
            result["upstreamReads"],
        )
        fields = collector.finish(
            result["observedProfile"],
            result["witnesses"],
            result["metrics"],
            result["isolation"],
            request_ids=schedules["measured"],
        )
        require_fields(
            fields,
            {
                "isolationProof",
                "peakRssBytes",
                "allocatedBytes",
                "phaseCpuUs",
                "metricMethods",
            },
            "incomplete collector output",
        )
        supervisor.shutdown()
        gate.require(
            not (Path(config["cgroup"]) / "cgroup.procs")
            .read_text(encoding="ascii")
            .strip(),
            "serving workers not drained and removed at shutdown",
        )
        return {"job": job, "clientSamples": samples, **fields}
    finally:
        try:
            if collector is not None:
                collector.close()
        finally:
            supervisor.close()


def interrupted(_signum, _frame):
    raise gate.Invalid("adapter interrupted")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    for flag in ("config", "plan", "job", "evidence"):
        parser.add_argument("--" + flag, required=True)
    args = parser.parse_args(argv)
    started = time.monotonic()
    try:
        (
            plan_path,
            _job_path,
            run_dir,
            plan,
            cases,
            job,
            cgroup,
            program,
            cfg_path,
            cfg,
        ) = preflight(args)
        from client import prepare
        from evidence import Collector

        signal.signal(signal.SIGTERM, interrupted)
        client = prepare(plan_path, plan, job, cases)
        supervisor = Supervisor(
            program,
            cfg_path,
            plan_path,
            job,
            run_dir,
            started + plan["timeoutSeconds"] - 0.5,
        )
        supervisor.remaining()
        result = lifecycle(
            client,
            supervisor,
            lambda workers, excluded: Collector(
                run_dir, job, cgroup, workers, excluded
            ),
            run_dir,
            job,
            cfg,
        )
        supervisor.remaining()
        gate.require(
            gate.sha_file(plan_path) == job["planSha256"],
            "approved plan changed during execution",
        )
        # The gate analyzer independently revalidates the completed evidence.
        write_json(run_dir / "observation.json", result)
        return 0
    except (
        ValueError,
        OSError,
        KeyError,
        TypeError,
        RuntimeError,
        ImportError,
        subprocess.SubprocessError,
        KeyboardInterrupt,
    ) as err:
        print(
            f"STOP: local adapter refused or incomplete ({type(err).__name__})",
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    sys.exit(main())
