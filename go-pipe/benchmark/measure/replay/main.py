#!/usr/bin/python3 -I
"""Gate #72 response-replay driver; never fabricates approvals or observations."""

import argparse
import json
import os
import platform
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
MEASURE = HERE.parent
sys.path[:0] = [str(HERE), str(MEASURE)]

import evidence
import gate

CONFIG_FIELDS = ("schemaVersion", "variant", "ref", "supervisor", "workers", "cgroup", "modules")
MODULES = ("gate.py", "golden_evidence.py", "runtime_evidence.py", "adapter/evidence.py", "replay/evidence.py")
SAFETY = dict.fromkeys(("disposable", "externalEgressDisabled", "noRealCredentialsOrProductionState",
                       "readOnlyApprovedInputs", "privateProcessAndFilesystemContainment", "outsideCleanupArmed",
                       "preconfiguredCgroupPlacement", "authorizedFixtureTransport", "instrumentationReviewed"), True)
LIMIT = 4 << 20
need, exact, integer = evidence.need, evidence.exact, evidence.integer


def canonical(value):
    path = Path(value)
    need(path.is_absolute() and path.resolve(strict=True) == path and str(path) == value,
         "expected canonical absolute path")
    return path


def private_dir(path):
    s = path.stat()
    return stat.S_ISDIR(s.st_mode) and s.st_uid == os.geteuid() and stat.S_IMODE(s.st_mode) == 0o700


def native(root, desc):
    path, raw = evidence.artifact(root, desc)
    machine = {"aarch64": 183, "arm64": 183, "x86_64": 62, "amd64": 62}.get(platform.machine().lower())
    need(len(raw) >= 64 and raw[:7] == b"\x7fELF\x02\x01\x01" and machine is not None
         and int.from_bytes(raw[18:20], "little") == machine and os.access(path, os.X_OK),
         "expected approved executable ELF for this Linux host")
    return path


def reviewed(root, descriptor, expected):
    _, data = evidence.artifact(root, descriptor, LIMIT)
    receipt = evidence.decode(data)
    need(integer(receipt["schemaVersion"], 1, 1) and isinstance(receipt["reviewer"], str)
         and bool(receipt["reviewer"].strip())
         and all(evidence.equal(receipt[k], v) for k, v in expected.items()), "unbound review receipt")
    return receipt


def preflight(args):
    need(sys.platform == "linux" and os.getsid(0) == os.getpgrp() == os.getpid(),
         "replay must run in gate-owned Linux private session")
    plan_path, job_path, run_dir = map(canonical, (args.plan, args.job, args.evidence))
    root = plan_path.parent
    need(root.is_dir() and private_dir(run_dir) and root != run_dir
         and root not in run_dir.parents and run_dir not in root.parents,
         "approved inputs and private evidence must be separate trees")
    need(job_path == run_dir / "job.json" and Path.cwd() == run_dir
         and {p.name for p in run_dir.iterdir()} == {"job.json", "stdout.log", "stderr.log"}
         and all(stat.S_ISREG(p.lstat().st_mode) for p in run_dir.iterdir()),
         "expected unused gate-created replay directory")
    plan_raw = evidence.read_regular(plan_path, LIMIT)
    job_raw = evidence.read_regular(job_path, LIMIT)
    plan_sha = evidence.sha(plan_raw)
    plan, cases, rounds, seed = gate.load_plan(plan_path)
    job = evidence.decode(job_raw)
    variant = job["variant"]
    need(variant in evidence.MODES and job["scope"] == "response-replay"
         and any(evidence.equal(job, row) for row in gate.jobs(plan, cases, rounds, seed, plan_sha))
         and run_dir == gate.evidence_path(run_dir.parent, job), "wrong scheduled replay job or evidence path")
    need(set(job["counts"]) == {job["case"]} and integer(job["concurrency"], 1, 256)
         and integer(job["counts"][job["case"]], job["concurrency"], 8192)
         and integer(job["warmupRequests"], 1, 8192) and integer(plan["timeoutSeconds"], 1, 3600),
         "unsupported replay schedule bounds")
    adapter = plan["adapters"][variant]
    executable, _ = evidence.artifact(root, adapter["executable"], LIMIT)
    need(executable == Path(__file__).resolve() and adapter["args"] == ["--config", args.config],
         "unapproved replay entrypoint or arguments")
    config_desc = plan["adapterRuntimeConfigs"][variant]
    config_path, raw = evidence.artifact(root, config_desc, LIMIT)
    need(config_desc["file"] == args.config, "unapproved runtime config argument")
    cfg = evidence.decode(raw)
    exact(cfg, CONFIG_FIELDS, "wrong replay runtime config fields")
    need(integer(cfg["schemaVersion"], 1, 1) and cfg["variant"] == variant and cfg["ref"] == job["ref"],
         "unbound replay runtime config")
    exact(cfg["workers"], ("go",), "expected one approved Go worker")
    exact(cfg["workers"]["go"], ("executable", "buildReceipt"), "wrong Go build descriptor")
    worker = cfg["workers"]["go"]
    program = native(root, cfg["supervisor"])
    need(native(root, worker["executable"]) != program, "worker and supervisor must differ")
    reviewed(root, worker["buildReceipt"], {"kind": "reviewed-local-adapter-build", "variant": variant,
             "ref": job["ref"], "role": "go", "executableSha256": worker["executable"]["sha256"],
             "buildAndEntrypointVerified": True})
    exact(cfg["modules"], MODULES, "wrong companion module pins")
    for name, desc in cfg["modules"].items():
        path, _ = evidence.artifact(root, desc, LIMIT)
        need(path == MEASURE / name, "companion source does not match runtime import")
    approval_path = root / plan["localApprovalFile"]
    need(approval_path.resolve(strict=True) == approval_path and root in approval_path.parents,
         "uncontained local approval")
    approval = evidence.decode(evidence.read_regular(approval_path, LIMIT))
    need(integer(approval["schemaVersion"], 1, 1) and approval["planSha256"] == plan_sha
         and isinstance(approval["reviewer"], str) and bool(approval["reviewer"].strip())
         and all(approval[k] is True for k in ("approvedForLocalExecution", "noProductionOrExternalNetwork",
                                                "sandboxEgressDisabled")), "exact plan is not approved for local execution")
    reviewed(root, approval["adapterSandboxReceipts"][variant], {"kind": "reviewed-local-adapter-sandbox",
             "planSha256": plan_sha, "configSha256": config_desc["sha256"], "variant": variant, **SAFETY})
    cgroup = evidence.check_leaf(cfg["cgroup"], empty=True)
    fixture = evidence.fixture_source(plan_path, plan, job)

    def unchanged():
        need(evidence.read_regular(plan_path, LIMIT) == plan_raw and evidence.read_regular(job_path, LIMIT) == job_raw,
             "plan or job changed during replay")

    unchanged()
    return run_dir, plan_path, config_path, program, job, cfg, plan["timeoutSeconds"], cgroup, fixture, unchanged


def write_json(path, obj):
    data = json.dumps(obj, sort_keys=True, allow_nan=False, separators=(",", ":")).encode("utf-8") + b"\n"
    fd, name = tempfile.mkstemp(prefix=".publish-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.link(name, path)
    finally:
        Path(name).unlink()
    return {"file": path.name, "sha256": evidence.sha(data), "bytes": len(data)}


class Supervisor:
    OPS = ("setup", "warmup", "begin-measured", "measured", "end-measured", "collect", "shutdown")

    def __init__(self, path, config, plan, run_dir, job, deadline):
        self.run_dir, self.job, self.deadline = run_dir, job, deadline
        self.sequence, self.proc = 0, None
        self.control = run_dir / "supervisor-control"
        self.control.mkdir(mode=0o700)
        self.argv = [str(path), "--config", str(config), "--plan", str(plan), "--job",
                     str(run_dir / "job.json"), "--evidence", str(run_dir), "--control", str(self.control)]

    def start(self):
        env = {"LC_ALL": "C", "TZ": "UTC", "HOME": str(self.run_dir), "TMPDIR": str(self.run_dir)}
        with ((self.run_dir / "supervisor.stdout.log").open("xb") as out,
              (self.run_dir / "supervisor.stderr.log").open("xb") as err):
            self.proc = subprocess.Popen(self.argv, cwd=self.run_dir, env=env, stdin=subprocess.DEVNULL,
                                         stdout=out, stderr=err, shell=False)

    def remaining(self):
        remaining = self.deadline - time.monotonic()
        need(remaining > 0, "replay lifecycle timed out")
        return remaining

    def call(self, op, **payload):
        self.remaining()
        need(self.sequence < len(self.OPS) and self.OPS[self.sequence] == op, "out-of-order replay command")
        self.sequence += 1
        prefix = f"{self.sequence:02}"
        expected = {"schemaVersion": 1, "sequence": self.sequence, "job": self.job, "operation": op}
        write_json(self.control / f"{prefix}.request.json", {**expected, "payload": payload})
        response = self.control / f"{prefix}.response.json"
        while True:
            try:
                raw = evidence.read_regular(response, LIMIT, private=True)
                break
            except FileNotFoundError:
                if self.proc.poll() is not None:
                    # A successful shutdown can publish just before process exit.
                    try:
                        raw = evidence.read_regular(response, LIMIT, private=True)
                        break
                    except FileNotFoundError as exc:
                        raise evidence.EvidenceError("supervisor exited without replay response; see supervisor.stderr.log") from exc
                time.sleep(min(0.01, self.remaining()))
        self.remaining()
        obj = evidence.decode(raw)
        exact(obj, (*expected, "payload"), "invalid replay response envelope")
        need(all(evidence.equal(obj[k], v) for k, v in expected.items()), "unbound supervisor response")
        return obj["payload"]

    def shutdown(self):
        exact(self.call("shutdown"), (), "invalid replay shutdown acknowledgment")
        need(self.proc.wait(timeout=self.remaining()) == 0, "supervisor shutdown failed")

    def close(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=0.5)


def roster(payload, supervisor_pid):
    exact(payload, ("workers", "excludedPids"), "wrong replay ready fields")
    exact(payload["workers"], ("go",), "wrong replay worker roster")
    pid = payload["workers"]["go"]
    need(integer(pid, 2, 2**31 - 1) and pid not in (os.getpid(), supervisor_pid)
         and payload["excludedPids"] == [] and all(os.getsid(p) == os.getsid(0) and os.getpgid(p) == os.getpgrp()
         for p in (pid, supervisor_pid)), "replay worker or supervisor escaped gate session")
    return pid


def completed(payload, count):
    exact(payload, ("completed",), "invalid replay phase response")
    need(integer(payload["completed"], count, count), "wrong completed replay count")


def lifecycle(supervisor, run_dir, job, cfg, cgroup, fixture, unchanged):
    case = job["case"]
    schedules = {"warmup": [f"w_{i + 1}" for i in range(job["warmupRequests"])],
                 "measured": [f"m_{i + 1}" for i in range(job["counts"][case])]}
    collector = None
    try:
        supervisor.start()
        pid = roster(supervisor.call("setup", schedules=schedules), supervisor.proc.pid)
        collector = evidence.ReplayCollector(run_dir, job, cgroup, pid,
                                            cfg["workers"]["go"]["executable"]["sha256"], supervisor.proc.pid)
        completed(supervisor.call("warmup"), len(schedules["warmup"]))
        warm = time.monotonic_ns()
        start = collector.begin()
        ack = supervisor.call("begin-measured", startNs=start)
        exact(ack, ("workerStartNs",), "missing replay worker start")
        measured = time.monotonic_ns()
        need(integer(ack["workerStartNs"], start, measured), "worker start outside replay window")
        completed(supervisor.call("measured"), len(schedules["measured"]))
        drained = time.monotonic_ns()
        tail = supervisor.call("end-measured", measuredDrainedNs=drained)
        exact(tail, ("workerEndNs",), "missing replay worker end")
        end = collector.end()
        need(integer(tail["workerEndNs"], drained, end), "worker end outside replay window")
        window = {"startNs": start, "endNs": end, "warmupDrainedNs": warm,
                  "measuredStartNs": measured, "measuredDrainedNs": drained}
        payload = supervisor.call("collect", **window)
        metrics, samples = collector.finish(payload, request_ids=dict.fromkeys(schedules["measured"], case),
                                          fixture=fixture, window=window,
                                          worker_window=(ack["workerStartNs"], tail["workerEndNs"]))
        supervisor.shutdown()
        evidence.check_leaf(cgroup, empty=True)
        unchanged()
        sample_desc = write_json(run_dir / "client-samples.json", samples)
        write_json(run_dir / "observation.json", {"job": job, "clientSamples": sample_desc, **metrics})
    finally:
        try:
            if collector is not None:
                collector.close()
        finally:
            supervisor.close()


def interrupted(_signum, _frame):
    raise evidence.EvidenceError("replay interrupted")


def main(argv=None):
    parser = argparse.ArgumentParser(allow_abbrev=False, description=__doc__)
    for option in ("config", "plan", "job", "evidence"):
        parser.add_argument("--" + option, required=True)
    args = parser.parse_args(argv)
    try:
        signal.signal(signal.SIGTERM, interrupted)
        run_dir, plan, config, path, job, cfg, limit, cgroup, fixture, unchanged = preflight(args)
        supervisor = Supervisor(path, config, plan, run_dir, job, time.monotonic() + limit)
        lifecycle(supervisor, run_dir, job, cfg, cgroup, fixture, unchanged)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, subprocess.SubprocessError) as exc:
        print(f"replay adapter refused: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
