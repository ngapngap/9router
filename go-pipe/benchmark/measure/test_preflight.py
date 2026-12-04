"""Synthetic staged inputs only: no genuine receipts, binaries or benchmark evidence."""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import preflight as p
from golden_evidence import GO_PACKAGE, GO_TEST, ORACLE_CLOCK, ORACLE_REF, ORACLE_SCOPE, P1_POLICY


class PreflightTests(unittest.TestCase):
    def put(self, key, value, executable=False):
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        path.write_bytes(raw)
        if executable:
            path.chmod(0o755)
        return {"file": key, "sha256": p.gate.sha_file(path), "bytes": len(raw)}

    def receipt(self, key, **fields):
        return self.put(key, {"schemaVersion": 1, "reviewer": "UNIT TEST ONLY", **fields})

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.cg = self.root / "cgroup"
        self.refs = {name: f"git:{n:040x}" for n, name in enumerate(p.gate.ALL, 1)}
        self.profile = dict(cpuMax="50000 100000", memoryMax="1048576", cpuset="0", nodeCoalesceUs=3000, goCoalesceUs=3000)
        profile_inputs = {key: self.put(f"{key}.json", {"unit": key}) for key in ("traffic", "logging", "db", "policy", "host")}
        self.profile.update({f"{key}Sha256": v["sha256"] for key, v in profile_inputs.items()})
        fixture = self.put("dummy.sse", b"data: [DONE]\n\n")
        double = self.put("double.sse", b"data: [DONE]\n\ndata: [DONE]\n\n")
        self.cases = {}
        for route in ("autoclaw-direct", "chat-responses"):
            for tier in (200, 3000):
                key = f"{route}-{tier}"
                self.cases[key] = dict(id=key, route=route, purpose="measure", expectedStatus=200,
                                       promptBytes=250000, upstreamChunks=tier, outputTokens=tier,
                                       contentFrames=tier, usageSource="reported", origin="synthetic",
                                       request=fixture, upstream=fixture, chunks=fixture)
        for key in sorted(p.gate.REQUIRED_EDGE_CASES):
            queue = key == "autoclaw-queue"
            self.cases[key] = dict(id=key, route="autoclaw-direct", purpose="queue" if queue else "edge",
                                   expectedStatus=429 if queue else 200, promptBytes=1, upstreamChunks=2,
                                   outputTokens=None, contentFrames=0, usageSource="none", origin="synthetic",
                                   request=fixture, upstream=double, chunks=fixture)
        auth = "autoclaw-direct-3000"
        authentic = self.cases[auth]
        proof = self.put("placeholder.json", {"notEvidence": True})
        intake = self.put("intake.json", dict(schemaVersion=1, effectiveEgress="direct", redactionReviewed=True,
                          origin="authorized-redacted", approvalRef="unit", usageSource="reported",
                          egressEvidenceSha256=proof["sha256"], upstream=fixture, chunks=fixture))
        authentic.update(origin="authorized-redacted", provenance=dict(effectiveEgress="direct", approvalRef="unit",
                         approvalSha256=intake["sha256"], egressEvidenceSha256=proof["sha256"]))
        manifest = self.put("fixtures.json", dict(schemaVersion=1, cases=list(self.cases.values())))
        workload = {auth: dict(eligible=True, requests=2, mixCount=2)}
        self.plan = dict(schemaVersion=1, environment="isolated-local-replay", rounds=3, concurrency=2,
                         warmupRequests=1, seed=44, timeoutSeconds=3, profile=self.profile,
                         profileArtifacts=profile_inputs, fixtures=manifest, workload=workload,
                         measureFullMix=True, localApprovalFile="approval.json", adapters={}, adapterRuntimeConfigs={})
        self.plan["review"] = dict(
            authenticCase=auth,
            redaction=self.receipt("redaction.json", kind="authorized-redacted-autoclaw", case=auth,
                                   fixture=authentic, redactionVerified=True, reportedUnbufferedTokensVerified=True,
                                   authorizedIntakeEvidence=intake, effectiveEgressEvidence=proof),
            parity=self.parity(manifest, fixture, proof),
            coalescedBaseline=self.receipt("coalesced.json", kind="coalesced-baseline", ref=self.refs["gdoa-coalesced"],
                                            postP1Verified=True, coalescingVerified=True, windowUs=3000,
                                            coalescingSourceEvidence=proof),
            mix=self.receipt("mix.json", kind="representative-cpu-mix", basis="reviewed-effective-lane-and-request-mix",
                             profile=self.profile, fixturesSha256=manifest["sha256"], workload=workload,
                             covers100Percent=True, effectiveLanePopulationEvidence=proof),
        )
        driver = self.put("staged/adapter/main.py", (p.HERE / "adapter/main.py").read_bytes(), True)
        modules = {}
        for key in p.MODULES:
            src = "adapter/" + key if key in ("client.py", "evidence.py") else key
            modules[key] = self.put("staged/" + src, (p.HERE / src).read_bytes())
        supervisor = self.put("sandbox-supervisor", b"\x7fELFunit-test-supervisor", True)
        self.configs = {}
        self.put("cgroup/cpuset.cpus.effective", b"0\n")
        for variant in p.gate.ALL:
            ref = self.refs[variant]
            adapter = dict(ref=ref, args=[])
            if variant in p.gate.FULL:
                adapter.update(executable=driver, args=["--config", variant + ".json"])
                workers = {}
                for role in sorted(p.driver.ROLES[variant]):
                    worker = self.put(f"{variant}-{role}", b"\x7fELFunit-test-worker", True)
                    workers[role] = dict(executable=worker, buildReceipt=self.receipt(
                        f"{variant}-{role}.json", kind="reviewed-local-adapter-build", variant=variant,
                        ref=ref, role=role, executableSha256=worker["sha256"], buildAndEntrypointVerified=True))
                leaf = self.cg / "parent" / variant
                self.configs[variant] = dict(schemaVersion=1, variant=variant, ref=ref, workers=workers,
                                             supervisor=supervisor, cgroup=str(leaf), modules=modules)
                for directory in (leaf.parent, leaf):
                    for field, filename in p.kernel._CONTROLS.items():
                        self.put(str(directory.relative_to(self.root) / filename), self.profile[field].encode())
                for file, body in {"cgroup.procs": b"", "cgroup.events": b"populated 0\n",
                                   "cpu.stat": b"usage_usec 0\nuser_usec 0\nsystem_usec 0\n"}.items():
                    self.put(str(leaf.relative_to(self.root) / file), body)
            else:
                adapter["executable"] = self.put(variant, variant.encode(), True)
            self.plan["adapters"][variant] = adapter
        self.save()

    def parity(self, manifest, fixture, proof, failed=False):
        vitest = self.put("vitest.json", dict(success=True, numFailedTests=0, numFailedTestSuites=0, testResults=[
            dict(name=path, status="passed", assertionResults=[dict(title=title, status="passed") for title in titles])
            for path, titles in P1_POLICY.items()]))
        regression = self.put("regression.json", dict(schemaVersion=1, sourceRef=ORACLE_REF, exitCode=0,
                              approvalRef="unit", vitestReport=vitest))
        golden = self.put("golden.json", dict(schemaVersion=1, sourceRef=ORACLE_REF, scope=ORACLE_SCOPE,
                          fixtureManifestSha256=manifest["sha256"], captureClockMs=ORACLE_CLOCK, nodeVersion="v22.0.0",
                          regressions=dict(approvalRef="unit", receiptSha256=regression["sha256"], vitestReportSha256=vitest["sha256"]),
                          cases=[dict(caseId=key, status=c["expectedStatus"], wire=fixture, truncations=[],
                                      contentType="application/json" if c["expectedStatus"] == 429 else "text/event-stream",
                                      rawUsage=None if c["outputTokens"] is None else dict(completion_tokens=c["outputTokens"]))
                                 for key, c in self.cases.items()]))
        integration = "a" * 40
        binding = (f"PIPE_GOLDEN_BIND oracleRef={ORACLE_REF} fixturesSha256={manifest['sha256']} "
                   f"goldensSha256={golden['sha256']} regressionReceiptSha256={regression['sha256']} integrationRef={integration}")
        def event(action, name=None, **extra):
            return {"Package": GO_PACKAGE, "Action": action, **({"Test": name} if name else {}), **extra}
        status = "fail" if failed else "pass"
        rows = [event("start"), event("run", GO_TEST), event("output", GO_TEST, Output=f"golden_test.go:23: {binding}")]
        for key in self.cases:
            name = f"{GO_TEST}/{key}"
            rows.extend([event("run", name), event(status, name)])
        rows.extend([event(status, GO_TEST), event(status)])
        go_json = self.put("go.jsonl", "\n".join(map(json.dumps, rows)).encode())
        build = self.receipt("build.json", kind="golden-integration-build", integrationRef=integration,
                             fixturesSha256=manifest["sha256"], goldenReportSha256=golden["sha256"], goTestJsonSha256=go_json["sha256"],
                             refs=self.refs, cleanCheckoutVerified=True, dedicatedUncachedGoTestVerified=True,
                             candidateBuildMatchesTestedIntegration=True, sourceBuildEvidence=proof)
        return self.receipt("parity.json", kind="post-p1-semantic-parity", refs=self.refs, fixturesSha256=manifest["sha256"],
                            requiredCoverageComplete=True, oraclePostP1Verified=True, applicableByteParityVerified=True,
                            queueAndProtocolEdgeCasesVerified=True, oracleRegressionEvidence=regression, goldenReport=golden,
                            goTestJson=go_json, integrationRef=integration, integrationBuild=build)

    def save(self):
        configs = self.plan["adapterRuntimeConfigs"]
        for variant, cfg in self.configs.items():
            configs[variant] = self.put(variant + ".json", cfg)
        plan_hash = self.put("plan.json", self.plan)["sha256"]
        self.path = self.root / "plan.json"
        self.sandbox = {variant: self.receipt(f"sandbox-{variant}.json", kind="reviewed-local-adapter-sandbox",
                        planSha256=plan_hash, configSha256=configs[variant]["sha256"], variant=variant, **p.driver.SAFETY)
                        for variant in self.configs}
        self.receipt("approval.json", planSha256=plan_hash, adapterSandboxReceipts=self.sandbox,
                     **dict.fromkeys(p.APPROVAL_FLAGS, True))

    def inspect_linux(self):
        with (patch.object(p.sys, "platform", "linux"), patch.object(p.kernel, "_CGROUP", self.cg),
              patch.object(p.kernel, "_visible_cgroup_mount", return_value=("1", "0:1", "/", "cgroup2")),
              patch.object(p.kernel, "_membership", return_value=("/operator", b"0::/operator\n"))):
            return p.inspect(self.path, True)

    def snapshot(self):
        return {str(f.relative_to(self.root)): f.read_bytes() if f.is_file() else None for f in self.root.rglob("*")}

    def test_fully_staged_read_only_with_mock_kernel(self):
        before = self.snapshot()
        report, code = self.inspect_linux()
        self.assertEqual(code, 0, report)
        self.assertEqual(report["status"], "ADMISSION_READY_FOR_REVIEWED_RUN")
        self.assertEqual(report["sections"]["linuxCgroup"]["status"], "PASS")
        self.assertEqual(self.inspect_linux(), (report, code))
        self.assertEqual(self.snapshot(), before)

    def test_reports_independent_missing_inputs_and_wrong_replay(self):
        source = p.HERE / "replay/collect.py"
        self.plan["adapters"]["go-uds-replay"]["executable"] = self.put("renamed-driver", source.read_bytes(), True)
        self.save()
        for key in ("go-pure-replay", "redaction.json", "sandbox-slim.json", "go-uds-go.json", "gdoa-coalesced-node", "sandbox-supervisor", "policy.json"):
            (self.root / key).unlink()
        report, code = p.inspect(self.path)
        self.assertEqual(code, 2)
        self.assertEqual(report["decision"], "STOP")
        keys = {error["key"] for s in report["sections"].values() for error in s["errors"]}
        self.assertTrue({"adapters.go-uds-replay.executable", "adapters.go-pure-replay.executable", "review.redaction", "profileArtifacts.policy",
                         "localApprovalFile.adapterSandboxReceipts.slim", "adapterRuntimeConfigs.go-uds.workers.go.buildReceipt",
                         "adapterRuntimeConfigs.gdoa-coalesced.workers.node.executable", "adapterRuntimeConfigs.slim.supervisor"} <= keys, keys)
        (self.root / "approval.json").unlink()
        report, code = p.inspect(self.path)
        self.assertEqual(code, 2)
        self.assertEqual(report["sections"]["localApproval"]["status"], "FAIL")
        self.assertEqual(report["sections"]["parity"]["status"], "PASS")

    def test_kernel_leaf_descendants_occupation_and_ancestor_quota(self):
        slim, coalesced = (self.cg / "parent" / name for name in p.gate.FULL[:2])
        (slim / "child").mkdir()
        (coalesced / "cgroup.events").write_bytes(b"populated 1\n")
        (self.cg / "parent/cpu.max").write_bytes(b"25000 100000\n")
        report, code = self.inspect_linux()
        self.assertEqual(code, 2)
        self.assertEqual([e["key"] for e in report["sections"]["linuxCgroup"]["errors"]],
                         [f"adapterRuntimeConfigs.{name}.cgroup" for name in p.gate.FULL])

    def test_non_linux_and_skipped_cgroup(self):
        with patch.object(p.sys, "platform", "win32"):
            report, code = p.inspect(self.path, True)
        self.assertEqual(code, 2)
        self.assertEqual(report["sections"]["linuxCgroup"]["status"], "FAIL")
        report, code = p.inspect(self.path)
        self.assertEqual(code, 0)
        self.assertEqual(report["sections"]["linuxCgroup"]["status"], "SKIPPED")

    def test_incomplete_golden_and_protocol_only_supervisor(self):
        self.plan["review"]["parity"] = self.parity(self.plan["fixtures"],
            self.cases["autoclaw-direct-3000"]["request"], self.put("proof.json", {}), failed=True)
        self.configs["slim"]["supervisor"] = self.put("stub", b"\x7fELF" + p.STUB, True)
        self.save()
        report, code = p.inspect(self.path)
        self.assertEqual(code, 2)
        self.assertEqual(report["sections"]["parity"]["errors"][0]["key"], "review.parity.goldenEvidence")
        self.assertEqual(report["sections"]["slim"]["errors"][0]["key"], "adapterRuntimeConfigs.slim.supervisor")

    def stage_replay(self):
        source = self.put("staged/replay/main.py", (p.HERE / "replay/main.py").read_bytes(), True)
        modules = {key: self.put("staged/" + key, (p.HERE / key).read_bytes()) for key in p.REPLAY_MODULES}
        for variant in p.gate.REPLAY:
            self.plan["adapters"][variant].update(executable=source, args=["--config", variant + ".json"])
            cfg = self.configs[variant] = dict(self.configs["go-uds"], variant=variant, ref=self.refs[variant], modules=modules)
            worker = self.put(variant + "-go", b"\x7fELF" + variant.encode(), True)
            cfg["workers"] = {"go": dict(executable=worker, buildReceipt=self.receipt(
                variant + "-build.json", kind="reviewed-local-adapter-build", variant=variant, ref=cfg["ref"],
                role="go", executableSha256=worker["sha256"], buildAndEntrypointVerified=True))}
        self.save()

    def test_replay_contract_for_both_drivers(self):
        self.stage_replay()
        report, code = self.inspect_linux()
        self.assertEqual(code, 0, report)
        for variant in p.gate.REPLAY:
            self.assertEqual(report["sections"][variant]["status"], "PASS")

    def test_replay_preflight_reports_stub_build_sandbox_and_cgroup(self):
        self.stage_replay()
        pure, uds = "go-pure-replay", "go-uds-replay"
        self.configs[pure]["supervisor"] = self.put("replay-stub",
            b"\x7fELF" + b"x" * ((128 << 10) - 8) + p.REPLAY_STUB, True)
        self.save()
        (self.root / (uds + "-build.json")).unlink()
        (self.root / ("sandbox-" + pure + ".json")).unlink()
        (Path(self.configs[uds]["cgroup"]) / "cgroup.events").write_bytes(b"populated 1\n")
        report, code = self.inspect_linux()
        self.assertEqual(code, 2)
        keys = {e["key"] for section in report["sections"].values() for e in section["errors"]}
        self.assertTrue({f"adapterRuntimeConfigs.{pure}.supervisor", f"adapterRuntimeConfigs.{uds}.workers.go.buildReceipt",
                         f"localApprovalFile.adapterSandboxReceipts.{pure}", f"adapterRuntimeConfigs.{uds}.cgroup"} <= keys, keys)

    def test_offline_runner_is_not_adapter(self):
        offline = (p.HERE / "replay/run-offline.py").read_bytes()
        self.plan["adapters"]["go-pure-replay"]["executable"] = self.put("renamed-offline", offline, True)
        self.save()
        report, code = p.inspect(self.path)
        self.assertEqual(code, 2)
        self.assertEqual(report["sections"]["go-pure-replay"]["errors"][0]["key"], "adapters.go-pure-replay.executable")

    def test_cli_without_B_does_not_write_bytecode_or_inputs(self):
        tree = self.root / "cli"
        for name in ("preflight.py", "gate.py", "runtime_evidence.py", "golden_evidence.py", "adapter/main.py",
                     "adapter/evidence.py", "adapter/client.py"):
            out = tree / name
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(p.HERE / name, out)
        before = self.snapshot()
        proc = subprocess.run([sys.executable, "-E", str(tree / "preflight.py"), "--plan", str(self.path)],
                              cwd=self.root, capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, (proc.stdout, proc.stderr))
        self.assertEqual(json.loads(proc.stdout)["sections"]["linuxCgroup"]["status"], "SKIPPED")
        self.assertEqual(self.snapshot(), before)
