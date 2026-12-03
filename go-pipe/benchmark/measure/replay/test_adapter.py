"""Synthetic lifecycle tests; never produce approved benchmark evidence."""

import importlib.util
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


driver = load("gate72_replay_driver_test", HERE / "main.py")
e = driver.evidence
k = e._kernel
PURE, UDS = "go-pure-replay", "go-uds-replay"


class AdapterTests(unittest.TestCase):
    def put(self, root, name, data):
        p = root / name
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(data, bytes):
            p.write_bytes(data)
            return {"file": name, "sha256": e.sha(data), "bytes": len(data)}
        return {**driver.write_json(p, data), "file": name}

    def fixture(self, root, variant, truncated=False):
        uds = variant == UDS
        wire = (b'event: response.output_text.delta\ndata: {"delta":"hello","type":"response.output_text.delta"}\n\ndata: [DONE]\n\n'
                if uds else b'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n')
        sizes = [7, 12, len(wire) - 19]
        case = dict(id="unit-stream", route="chat-responses" if uds else "autoclaw-direct",
                    origin="synthetic" if uds else "authorized-redacted", purpose="measure", promptBytes=8,
                    contentFrames=1, expectedStatus=200, usageSource="reported", outputTokens=2, upstreamChunks=3)
        for key, raw in (("request", {"model": "unit"}), ("upstream", wire), ("chunks", sizes)):
            case[key] = self.put(root, key, raw)
        manifest = self.put(root, "fixtures.json", dict(schemaVersion=1, cases=[case]))
        golden = self.put(root, "golden.json", dict(schemaVersion=1, sourceRef=e.ORACLE_REF, scope=e.ORACLE_SCOPE,
                          captureClockMs=e.ORACLE_CLOCK, fixtureManifestSha256=manifest["sha256"],
                          cases=[dict(caseId=case["id"], status=200, contentType="text/event-stream",
                                      truncations=[truncated], rawUsage={"completion_tokens": 2},
                                      wire=self.put(root, "golden.sse", wire))]))
        parity = self.put(root, "parity.json", dict(goldenReport=golden))
        return case, wire, sizes, dict(fixtures=manifest, review={"parity": parity})

    def run_job(self, variant, fault=None, truncated=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            inputs, run, cg, proc = (root / x for x in ("inputs", "run", "cg", "proc"))
            run.mkdir()
            leaf = cg / "leaf"
            leaf.mkdir(parents=True)
            case, wire, sizes, plan = self.fixture(inputs, variant, truncated)
            cid = case["id"]
            profile = dict(cpuMax="50000 100000", cpuset="0", memoryMax="1048576", goCoalesceUs=100)
            observed = {}
            for key in sorted(k._PROFILE):
                observed[key] = self.put(run, key + ".json", {"unit": key})
                profile[key + "Sha256"] = observed[key]["sha256"]
            job = dict(scope="response-replay", variant=variant, case=cid, profile=profile, warmupRequests=1,
                       counts={cid: 2}, fixtureHashes={cid: {x: case[x]["sha256"] for x in ("request", "upstream", "chunks")}})
            fixture = e.fixture_source(inputs / "plan.json", plan, job)
            (cg / "cpuset.cpus.effective").write_bytes(b"0\n")
            for key, name in k._CONTROLS.items():
                (leaf / name).write_bytes(profile[key].encode() + b"\n")
            (leaf / "cgroup.stat").write_bytes(b"nr_descendants 0\n")
            (leaf / "cgroup.procs").write_bytes(b"")
            worker, client = 1_700_001, 1_700_002
            binary = self.put(proc, f"{worker}/exe", b"unit worker")
            cfg = {"workers": {"go": {"executable": binary}}}
            cpu = leaf / "cpu.stat"
            cpu.write_bytes(b"usage_usec 12\nuser_usec 10\nsystem_usec 2\n")
            steps, collectors, ticks = [], [], {}
            rss_event = threading.Event()
            real_collector = e.ReplayCollector

            def collector(*args):
                value = real_collector(*args)
                collectors.append(value)
                sample, close = value._sample, value.close

                def sample_and_signal():
                    sample()
                    if value._rss_samples[-1]["startNs"] >= getattr(value, "start_ns", 2**63):
                        rss_event.set()

                def close_and_note():
                    steps.append("collector.close")
                    close()

                value._sample = sample_and_signal
                value.close = close_and_note
                return value

            def put(name, data):
                return self.put(run, name, data)

            def envelope(name, **payload):
                return put(name + ".json", dict(schemaVersion=1, job=job, source=name, **payload))

            def collect(window):
                actual = wire.replace(b"hello", b"world") if fault == "wire" else wire
                if fault == "duplicate-done":
                    actual += b"data: [DONE]\n\n"
                digest = e.sha(actual)
                wire_desc = put(f"wire-{digest[:16]}.sse", actual)
                total = len(wire)
                upstream_sha = case["upstream"]["sha256"]
                pipeline = dict(bytes=total, sha256=upstream_sha, completeSegments=3, callSizes=sizes, eof=True)
                ids = ticks["schedules"]["measured"]
                stats = dict(usageSource="reported", terminal="truncated" if truncated and variant == PURE and fault != "terminal" else "eof",
                             truncated=truncated, rawUsage={"completion_tokens": 2})
                rows = [dict(id=rid, actualSseSha256=digest, actualSseBytes=len(actual), pipelineReads=pipeline,
                             stats=stats, e2eUs=100, ttftUs=10) for rid in ids]
                mode, transport = e.MODES[variant]
                results = put("replay-results.json", dict(schemaVersion=1, job=job, mode=mode, transport=transport,
                              workerPid=worker, clientPid=client, wireBlobs={digest: wire_desc}, requests=rows))
                ipc = None
                if variant == UDS or fault == "pure-ipc":
                    ipc_rows = [dict(id=rid, case=cid, route=case["route"], goPid=worker, clientPid=client,
                        ingressBytes=total, ingressSha256=upstream_sha, ingressSegments=3, ingressCallSizes=sizes,
                        pipelineReadBytes=total, pipelineReadSha256=upstream_sha, pipelineReadSegments=3,
                        pipelineReadCallSizes=sizes, egressBytes=len(actual), egressSha256=digest,
                        egressCallSizes=[60, len(actual) - 60], servingWriteSizes=[len(actual)]) for rid in ids]
                    if fault == "peer":
                        ipc_rows[0]["goPid"] = client
                    elif fault == "missing-peer":
                        del ipc_rows[0]["clientPid"]
                    elif fault == "cross-write":
                        ipc_rows[0]["servingWriteSizes"] = [50, len(actual) - 50]
                    ipc = envelope("replay-af-unix", phase="measured", requests=ipc_rows)
                flags = dict.fromkeys(k._ISOLATION, True)
                att = dict(reviewer="UNIT TEST ONLY", measuredRequests=dict.fromkeys(ids, cid), warmupCompleted=1,
                           **window, **flags)
                if fault == "reviewer":
                    att["reviewer"] = " "
                if fault == "isolation-bit":
                    att["noExternalNetwork"] = False
                if fault == "request-ids":
                    att["measuredRequests"] = {"m_9": cid}
                if fault == "warmup":
                    att["warmupCompleted"] = 0
                if fault == "shifted-attestation":
                    att["warmupDrainedNs"] -= 1
                isolation = envelope("approved-runtime-attestation", **att)
                if fault == "profile":
                    observed["host"] = put("wrong-profile.json", {"unit": "different"})
                zero = dict.fromkeys(k._PHASES, 0)
                metrics = envelope("worker-instrumentation", startNs=ticks["start"] if fault != "window" else window["measuredStartNs"] + 1,
                                   endNs=ticks["end"], workers=[dict(pid=worker,
                                   allocations=dict(before=100, after=99 if fault == "alloc" else 205,
                                       method="Go runtime.ReadMemStats TotalAlloc cumulative heap bytes"),
                                   phaseCpuUs=dict(before=zero, after=zero,
                                       method="Unpartitioned cgroup CPU retained in other"))])
                return dict(observedProfile=observed, isolation=None if fault == "missing-attestation" else isolation,
                            metrics=metrics, replayResults=results, ipcTrace=None if fault == "missing-ipc" else ipc)

            def call(op, **payload):
                steps.append(op)
                if fault == op:
                    raise e.EvidenceError("injected phase failure")
                if op == "setup":
                    ticks["schedules"] = payload["schedules"]
                    (leaf / "cgroup.procs").write_bytes(f"{worker}\n".encode())
                    return {"workers": {"go": worker}, "excludedPids": []}
                if op == "warmup":
                    return {"completed": 1}
                if op == "begin-measured":
                    ticks["start"] = time.monotonic_ns()
                    return {"workerStartNs": ticks["start"]}
                if op == "measured":
                    self.assertTrue(rss_event.wait(2), "unit fixture never observed RSS")
                    cpu.write_bytes(b"usage_usec 49\nuser_usec 40\nsystem_usec 9\n")
                    return {"completed": 2}
                if op == "end-measured":
                    ticks["end"] = time.monotonic_ns()
                    return {"workerEndNs": ticks["end"] if fault != "end-ack" else payload["measuredDrainedNs"] - 1}
                return collect(payload)

            def shutdown():
                steps.append("shutdown")
                if fault != "occupied":
                    (leaf / "cgroup.procs").write_bytes(b"")
                if fault == "descendants":
                    (leaf / "cgroup.stat").write_bytes(b"nr_descendants 1\n")

            def membership(pid):
                group = "/leaf" if pid == worker else "/operator"
                return group, f"0::{group}\n".encode()

            sup = SimpleNamespace(proc=SimpleNamespace(pid=client), start=lambda: steps.append("start"), call=call,
                                  shutdown=shutdown, close=lambda: steps.append("supervisor.close"))
            with ExitStack() as ctx:
                for obj, name, value in ((k, "_CGROUP", cg), (k, "_PROC", proc), (k, "_visible_cgroup_mount", lambda: (1, "0:1", "/", "cgroup2")),
                        (k, "_membership", membership), (k, "_process_identity", lambda pid: pid + 20),
                        (k, "_verify_affinity", lambda *_: None), (k, "_rss", lambda _: 8192),
                        (sys, "platform", "linux"), (os, "getsid", lambda _: 123), (os, "getpgid", lambda _: 123),
                        (os, "getpgrp", lambda: 123), (e, "ReplayCollector", collector)):
                    ctx.enter_context(patch.object(obj, name, value, create=True))
                if fault:
                    with self.assertRaises((e.EvidenceError, KeyError, TypeError)):
                        driver.lifecycle(sup, run, job, cfg, leaf, fixture, lambda: None)
                    self.assertFalse((run / "observation.json").exists())
                    self.assertEqual(steps[-2:], ["collector.close", "supervisor.close"])
                    if fault in ("measured", "collect"):
                        self.assertNotIn("shutdown", steps)
                    self.assertIsNone(collectors[0]._thread)
                else:
                    driver.lifecycle(sup, run, job, cfg, leaf, fixture, lambda: steps.append("unchanged"))
                    self.assertEqual(steps[-4:], ["shutdown", "unchanged", "collector.close", "supervisor.close"])
                    row = driver.gate.observation(run, job, {cid: case})
                    expected = dict(requestCount=2, tokens=4, upstreamChunks=6, cpuUs=37, userCpuUs=30,
                                    systemCpuUs=7, peakRssBytes=8192, allocatedBytes=105,
                                    phaseCpuUs=dict(request=0, response=0, ipc=0, other=37))
                    self.assertEqual({key: row[key] for key in expected}, expected)

    def test_pure_lifecycle_and_gate_reader(self):
        self.run_job(PURE)

    def test_uds_lifecycle_and_gate_reader_with_split_writes(self):
        self.run_job(UDS)

    def test_truncation_is_route_specific(self):
        self.run_job(PURE, truncated=True)
        self.run_job(UDS, truncated=True)
        self.run_job(PURE, "terminal", truncated=True)

    def test_rejects_invalid_witnesses_and_cleans_up(self):
        for name in ("wire", "duplicate-done", "peer", "missing-peer", "missing-ipc", "cross-write", "alloc",
                     "window", "end-ack", "reviewer", "isolation-bit", "request-ids", "warmup", "shifted-attestation",
                     "missing-attestation", "profile", "occupied", "descendants", "measured", "collect"):
            with self.subTest(name=name):
                self.run_job(UDS, name)
        self.run_job(PURE, "pure-ipc")

    def test_wrong_variant_rejected(self):
        with patch.object(sys, "platform", "linux"):
            for variant in ("slim", "go-uds"):
                with self.subTest(variant=variant), self.assertRaisesRegex(e.EvidenceError, "Linux replay job"):
                    e.ReplayCollector(None, {"scope": "response-replay", "variant": variant}, None, 1, "", 2)

    def test_strict_sse_json(self):
        self.assertFalse(e.equal(e.decode(b'{"count":1}'), e.decode(b'{"count":true}')))
        self.assertTrue(e.equal(e.decode(b'{"count":1}'), e.decode(b'{"count":1.00}')))
        with self.assertRaises(e.EvidenceError):
            e.frames(b'data: {"count":1,"count":2}\n\n')

    def test_isolated_imports_use_exact_companions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in (*driver.MODULES, "replay/main.py"):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(HERE.parent / name, path)
            code = '''
import importlib.util, sys
from pathlib import Path
root = Path(sys.argv[1]).resolve()
for name in ('evidence', 'main'):
    spec = importlib.util.spec_from_file_location('test_' + name, root / 'replay' / (name + '.py'))
    spec.loader.exec_module(importlib.util.module_from_spec(spec))
assert not {'adapter.main', 'adapter.client', 'client'} & sys.modules.keys()
assert not list(root.rglob('__pycache__'))
'''
            proc = subprocess.run([sys.executable, "-B", "-I", "-c", code, str(root)], capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, proc.stderr)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux POSIX path and permission checks")
    def test_preflight_permissions_and_missing_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            top = Path(tmp).resolve()
            root = top / "inputs"
            root.mkdir()
            case, _, _, plan = self.fixture(root, PURE)
            cid = case["id"]
            refs = {v: "git:" + f"{i:040x}" for i, v in enumerate(driver.gate.ALL, 1)}
            profile = dict(cpuMax="50000 100000", cpuset="0", memoryMax="1048576", goCoalesceUs=100, nodeCoalesceUs=100)
            files = {key: self.put(root, key + ".json", {"unit": key}) for key in k._PROFILE}
            profile.update({key + "Sha256": d["sha256"] for key, d in files.items()})
            module_desc = {name: self.put(root, "measure/" + name, (HERE.parent / name).read_bytes()) for name in driver.MODULES}
            executable = self.put(root, "measure/replay/main.py", (HERE / "main.py").read_bytes())
            machine = 183 if platform.machine().lower() in ("aarch64", "arm64") else 62
            elf = b"\x7fELF\x02\x01\x01" + b"\0" * 11 + machine.to_bytes(2, "little") + b"\0" * 44
            supervisor = self.put(root, "supervisor", elf)
            worker = self.put(root, "worker", elf + b"worker")
            for binary in (root / "supervisor", root / "worker", root / executable["file"]):
                binary.chmod(0o755)
            build = self.put(root, "build.json", dict(schemaVersion=1, reviewer="UNIT TEST ONLY",
                kind="reviewed-local-adapter-build", variant=PURE, role="go", ref=refs[PURE],
                executableSha256=worker["sha256"], buildAndEntrypointVerified=True))
            cg = top / "cg"
            leaf = cg / "leaf"
            leaf.mkdir(parents=True)
            (leaf / "cgroup.stat").write_bytes(b"nr_descendants 0\n")
            (leaf / "cgroup.procs").write_bytes(b"")
            cfg = self.put(root, "config.json", dict(schemaVersion=1, variant=PURE, ref=refs[PURE], supervisor=supervisor,
                workers={"go": dict(executable=worker, buildReceipt=build)}, modules=module_desc, cgroup=str(leaf)))
            plan.update(schemaVersion=1, environment="isolated-local-replay", rounds=3, seed=1, concurrency=2,
                        warmupRequests=1, timeoutSeconds=3, profile=profile, profileArtifacts=files, measureFullMix=True,
                        workload={cid: dict(eligible=True, requests=2, mixCount=2)}, localApprovalFile="approval.json",
                        adapterRuntimeConfigs={PURE: cfg}, adapters={v: dict(ref=ref, executable=executable,
                            args=["--config", "config.json"] if v == PURE else []) for v, ref in refs.items()})
            plan_pin = self.put(root, "plan.json", plan)
            sandbox = self.put(root, "sandbox.json", dict(schemaVersion=1, reviewer="UNIT TEST ONLY",
                kind="reviewed-local-adapter-sandbox", planSha256=plan_pin["sha256"], configSha256=cfg["sha256"],
                variant=PURE, **driver.SAFETY))
            self.put(root, "approval.json", dict(schemaVersion=1, reviewer="UNIT TEST ONLY", planSha256=plan_pin["sha256"],
                     approvedForLocalExecution=True, noProductionOrExternalNetwork=True, sandboxEgressDisabled=True,
                     adapterSandboxReceipts={PURE: sandbox}))
            job = next(j for j in driver.gate.jobs(plan, {cid: case}, 3, 1, plan_pin["sha256"]) if j["variant"] == PURE)
            run = driver.gate.evidence_path(top / "runs", job)
            run.mkdir(parents=True, mode=0o700)
            self.put(run, "job.json", job)
            for name in ("stdout.log", "stderr.log"):
                (run / name).touch()
            args = SimpleNamespace(config="config.json", plan=str(root / "plan.json"), job=str(run / "job.json"), evidence=str(run))
            original_cwd = Path.cwd()
            os.chdir(run)
            root.chmod(0o555)
            try:
                with (patch.object(driver, "__file__", str(root / executable["file"])),
                      patch.object(driver, "MEASURE", root / "measure"), patch.object(k, "_CGROUP", cg),
                      patch.object(os, "getsid", return_value=os.getpid()), patch.object(os, "getpgrp", return_value=os.getpid())):
                    self.assertEqual(driver.preflight(args)[4], job)
                    run.chmod(0o755)
                    with self.assertRaisesRegex(e.EvidenceError, "separate trees"):
                        driver.preflight(args)
                    run.chmod(0o700)
                    root.chmod(0o755)
                    (root / "sandbox.json").unlink()
                    with self.assertRaises(FileNotFoundError):
                        driver.preflight(args)
            finally:
                root.chmod(0o755)
                os.chdir(original_cwd)
