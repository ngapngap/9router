"""Contract/threshold tests; all measurements here are invented test data only."""

import copy
import json
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path
from unittest.mock import patch

import gate


class GateChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.auth = "autoclaw-direct-redacted-3000"
        self.other = "chat-responses-200"
        self.cases = {
            self.auth: {
                "route": "autoclaw-direct",
                "origin": "authorized-redacted",
                "upstreamChunks": 3000,
                "usageSource": "reported",
                "outputTokens": 3000,
                "promptBytes": 250000,
            },
            self.other: {
                "route": "chat-responses",
                "outputTokens": 200,
                "usageSource": "reported",
                "promptBytes": 250000,
            },
        }
        self.cases.update(
            {
                "autoclaw-queue": {
                    "route": "autoclaw-direct",
                    "purpose": "queue",
                    "expectedStatus": 429,
                    "promptBytes": 1,
                    "outputTokens": None,
                },
                "autoclaw-duplicate-done-edge": {
                    "route": "autoclaw-direct",
                    "purpose": "edge",
                    "comparison": "spec-single-done",
                    "promptBytes": 1,
                    "outputTokens": None,
                },
                "autoclaw-edge": {
                    "route": "autoclaw-direct",
                    "purpose": "edge",
                    "promptBytes": 1,
                    "outputTokens": None,
                },
            }
        )
        for case_id in gate.REQUIRED_EDGE_CASES - self.cases.keys():
            self.cases[case_id] = {
                "purpose": "edge",
                "route": "autoclaw-direct",
                "promptBytes": 1,
                "outputTokens": None,
            }
        for case in self.cases.values():
            if "purpose" not in case:
                case.update(purpose="measure", expectedStatus=200)
        for case_id, route, tier in (
            ("autoclaw-200", "autoclaw-direct", 200),
            ("chat-responses-3000", "chat-responses", 3000),
        ):
            self.cases[case_id] = {
                "route": route,
                "purpose": "measure",
                "expectedStatus": 200,
                "outputTokens": tier,
                "usageSource": "reported",
                "promptBytes": 250000,
            }
        refs = {variant: f"git:{index:040x}" for index, variant in enumerate(gate.ALL)}
        fixtures = "1" * 64
        profile = {"nodeCoalesceUs": 3000}
        lanes = {
            self.auth: {"mixCount": 6, "eligible": True},
            self.other: {"mixCount": 4, "eligible": False},
        }
        self.plan = {
            "profile": profile,
            "fixtures": {"sha256": fixtures},
            "workload": lanes,
            "adapters": {k: {"ref": v} for k, v in refs.items()},
            "measureFullMix": True,
        }
        proof = self.evidence("example", {"notActualEvidence": True})
        captured = {"sha256": "6" * 64, "bytes": 50}
        self.cases[self.auth].update(upstream=captured, chunks=captured)
        intake = self.evidence(
            "approved-redacted.json",
            {
                "schemaVersion": 1,
                "effectiveEgress": "direct",
                "redactionReviewed": True,
                "origin": "authorized-redacted",
                "approvalRef": "unit-only",
                "usageSource": "reported",
                "egressEvidenceSha256": proof["sha256"],
                "upstream": captured,
                "chunks": captured,
            },
        )
        self.cases[self.auth]["provenance"] = {
            "effectiveEgress": "direct",
            "approvalRef": "unit-only",
            "approvalSha256": intake["sha256"],
            "egressEvidenceSha256": proof["sha256"],
        }
        self.plan["review"] = {
            "authenticCase": self.auth,
            "parity": self.review(
                "parity",
                kind="post-p1-semantic-parity",
                refs=refs,
                fixturesSha256=fixtures,
                requiredCoverageComplete=True,
                oraclePostP1Verified=True,
                applicableByteParityVerified=True,
                queueAndProtocolEdgeCasesVerified=True,
                requiredChecks=20,
                passingChecks=20,
                checkedCaseIds=list(self.cases),
                oracleRegressionEvidence=proof,
                goldenReport=proof,
            ),
            "coalescedBaseline": self.review(
                "baseline",
                kind="coalesced-baseline",
                ref=refs[gate.FULL[1]],
                postP1Verified=True,
                coalescingVerified=True,
                windowUs=3000,
                coalescingSourceEvidence=proof,
            ),
            "mix": self.review(
                "mix",
                kind="representative-cpu-mix",
                basis="reviewed-effective-lane-and-request-mix",
                profile=profile,
                fixturesSha256=fixtures,
                workload=lanes,
                covers100Percent=True,
                effectiveLanePopulationEvidence=proof,
            ),
            "redaction": self.review(
                "redaction",
                kind="authorized-redacted-autoclaw",
                case=self.auth,
                fixture=self.cases[self.auth],
                redactionVerified=True,
                reportedUnbufferedTokensVerified=True,
                authorizedIntakeEvidence=intake,
                effectiveEgressEvidence=proof,
            ),
            "projection": self.review(
                "projection",
                kind="bounded-full-mix-projection",
                workload=lanes,
                fixturesSha256=fixtures,
                refs=refs,
                profile=profile,
                representativeUnderCombinedLoad=True,
                residualPathMeasured=True,
                denominatorLowerBoundValidated=True,
                combinedLoadEvidence=proof,
                extraCpuUsPerMixRequestUpper=0,
            ),
        }
        self.runs = {
            (case, variant): [{"cpuUsPerRequest": Fraction(cpu)}] * 3
            for case in (self.auth, self.other, gate.MIX)
            for variant, cpu in zip(gate.FULL, (1500, 1000, 400), strict=True)
        }
        self.runs.update(
            {
                (self.auth, variant): [{"cpuUsPerToken": Fraction(149)}] * 3
                for variant in gate.REPLAY
            }
        )

    def evidence(self, path, data):
        out = self.root / path
        out.write_text(json.dumps(data), encoding="utf-8")
        return {"file": path, "sha256": gate.sha_file(out)}

    def review(self, path, **fields):
        return self.evidence(
            path,
            {"reviewer": "unittest (not an approval)", "schemaVersion": 1, **fields},
        )

    def reduce(self):
        with patch.object(gate, "verify_parity", return_value=(20, 20, "pass")):
            return gate.reduce_gate(self.plan, self.cases, self.runs, self.root)

    def test_receipt_declared_counts_do_not_substitute_for_machine_evidence(self):
        with self.assertRaises(KeyError):
            gate.reduce_gate(self.plan, self.cases, self.runs, self.root)

    def test_each_required_tier_on_each_route(self):
        del self.cases["chat-responses-3000"]
        with self.assertRaisesRegex(gate.Invalid, "chat-responses 250 KB × 3000"):
            self.reduce()

    def test_intake_hash_must_match_provenance(self):
        self.cases[self.auth]["provenance"]["approvalSha256"] = "0" * 64
        # Keep outer review consistent; inner intake pin itself is the defect.
        red = self.plan["review"]["redaction"]
        data = gate.read_json(self.root / red["file"])
        data["fixture"] = self.cases[self.auth]
        self.plan["review"]["redaction"] = self.evidence(red["file"], data)
        with self.assertRaisesRegex(gate.Invalid, "provenance hash mismatch"):
            self.reduce()

    def test_inclusive_speed_coverage_and_full_mix_boundaries(self):
        checks = self.reduce()
        self.assertTrue(
            all(
                v["status"] == "PASS"
                for k, v in checks.items()
                if k != "semantic_goldens"
            )
        )
        self.assertEqual(checks["semantic_goldens"]["status"], "INDETERMINATE")
        self.assertEqual(gate.overall_status([], checks), "INDETERMINATE")
        self.assertEqual(checks["full_mix"]["upperVsCoalesced"], Fraction(2, 5))
        self.assertEqual(
            checks["eligible_cpu_coverage"]["lowerBaselineCpuShare"], Fraction(3, 5)
        )

    def test_strict_token_cutoff_and_no_fastest_repeat_selection(self):
        self.runs[self.auth, gate.REPLAY[1]] = [
            {"cpuUsPerToken": Fraction(x)} for x in (149, 150, 149)
        ]
        self.assertEqual(self.reduce()[gate.REPLAY[1]]["status"], "FAIL")

    def test_coverage_is_cpu_weighted_not_a_request_share(self):
        self.runs[self.other, gate.FULL[1]] = [{"cpuUsPerRequest": Fraction(2000)}] * 3
        coverage = self.reduce()["eligible_cpu_coverage"]
        self.assertEqual(coverage["lowerBaselineCpuShare"], Fraction(3, 7))
        self.assertEqual(coverage["status"], "FAIL")

    def test_projection_uses_measured_residual_and_fails_when_too_costly(self):
        self.plan["measureFullMix"] = False
        self.runs[self.other, gate.FULL[2]] = [{"cpuUsPerRequest": Fraction(1000)}] * 3
        full = self.reduce()["full_mix"]
        self.assertEqual(full["upperVsCoalesced"], Fraction(16, 25))
        self.assertEqual(full["status"], "FAIL")

    def test_projection_cannot_use_unbound_receipt(self):
        self.plan["measureFullMix"] = False
        (self.root / "projection").write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(gate.Invalid, "artifact hash mismatch"):
            self.reduce()

    def test_synthetic_long_fixture_cannot_clear_gate(self):
        self.cases[self.auth]["origin"] = "synthetic"
        with self.assertRaisesRegex(gate.Invalid, "missing eligible authentic"):
            self.reduce()

    def test_missing_observations_are_not_failure_or_pass(self):
        plan_file = self.root / "plan.json"
        plan_file.write_text("{}", encoding="utf-8")
        self.plan.update(warmupRequests=1, concurrency=1)
        for index, adapter in enumerate(self.plan["adapters"].values()):
            adapter["executable"] = {"sha256": f"{index:064x}"}
        for lane in self.plan["workload"].values():
            lane["requests"] = 2
        for case in self.cases.values():
            case.update(
                request={"sha256": "0" * 64},
                upstream={"sha256": "1" * 64},
                chunks={"sha256": "2" * 64},
            )
        report = gate.evaluate(
            plan_file, self.root / "absent", self.plan, self.cases, 3, 7
        )
        self.assertEqual(
            (report["status"], report["action"]), ("INDETERMINATE", "STOP")
        )

    def test_block_schedule_matches_request_seeds_across_variants(self):
        self.plan.update(warmupRequests=1, concurrency=1)
        for index, adapter in enumerate(self.plan["adapters"].values()):
            adapter["executable"] = {"sha256": f"{index:064x}"}
        for lane in self.plan["workload"].values():
            lane["requests"] = 2
        for case in self.cases.values():
            case.update(
                request={"sha256": "0" * 64},
                upstream={"sha256": "1" * 64},
                chunks={"sha256": "2" * 64},
            )
        jobs = list(gate.schedule(self.plan, self.cases, 3, 7))
        self.assertEqual(
            jobs, list(gate.schedule(copy.deepcopy(self.plan), self.cases, 3, 7))
        )
        for r in range(3):
            block = [
                j
                for j in jobs
                if j["case"] == self.auth
                and j["round"] == r
                and j["variant"] in gate.FULL
            ]
            self.assertEqual(len(block), 3)
            self.assertEqual(len({j["seed"] for j in block}), 1)
            self.assertEqual({j["scope"] for j in block}, {"full-request"})

    def test_quota_mismatch_rejected_before_consuming_cpu_counts(self):
        job = {
            "profile": {"cpuMax": "50000 100000", "cpuset": "0", "memoryMax": "1048576"}
        }
        expected_true = (
            "disposable",
            "noExternalNetwork",
            "noProductionCredentials",
            "allWorkersCounted",
            "clientAndMockExcluded",
            "warmupExcluded",
            "drainedAccountingIncluded",
            "unchangedEffectiveCgroup",
            "fixtureHashesVerified",
            "buildIdentityVerified",
            "scopeVerified",
        )
        actual_quota = self.root / "cpu.max"
        actual_quota.write_text("100000 100000\n", encoding="ascii")
        proof = self.review(
            "isolation",
            job=job,
            kind="cgroup-v2-local-run",
            cpuMax={"file": "cpu.max", "sha256": gate.sha_file(actual_quota)},
            **dict.fromkeys(expected_true, True),
        )
        self.evidence("observation.json", {"job": job, "isolationProof": proof})
        with self.assertRaisesRegex(gate.Invalid, "cgroup cpuMax mismatch"):
            gate.observation(self.root, job, self.cases)

    def test_path_escape_and_duplicate_json_are_rejected(self):
        with self.assertRaisesRegex(gate.Invalid, "escapes"):
            gate.contained(self.root, "../external")
        malformed = self.root / "duplicate.json"
        malformed.write_text('{"status":"FAIL","status":"PASS"}', encoding="utf-8")
        with self.assertRaisesRegex(gate.Invalid, "duplicate JSON key"):
            gate.read_json(malformed)


if __name__ == "__main__":
    unittest.main()
