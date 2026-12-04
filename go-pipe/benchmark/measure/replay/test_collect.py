import json
import tempfile
import unittest
from pathlib import Path

import collect


class TestReplayBridge(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def stage(self, mode):
        root = self.root

        def store(name, value):
            raw = value if isinstance(value, bytes) else json.dumps(value).encode()
            (root / name).write_bytes(raw)
            return {"file": name, "sha256": collect.digest(raw), "bytes": len(raw)}

        executable = store("worker.bin", b"synthetic executable descriptor")
        sha = executable["sha256"]
        lane = "test-replay"
        parts = {
            "request": store("req.json", {}),
            "upstream": store("up.sse", b"aaaaabbb"),
            "chunks": store("chunks.json", [5, 3]),
        }
        case = {
            "id": lane,
            **parts,
            "route": "autoclaw-direct",
            "usageSource": "reported",
            "outputTokens": 3,
            "expectedStatus": 200,
            "upstreamChunks": 2,
        }
        manifest = store("manifest.json", {"schemaVersion": 1, "cases": [case]})
        wire = store("wire.sse", b"data: [DONE]\n\n")
        golden = store(
            "goldens.json",
            {
                "schemaVersion": 1,
                "sourceRef": collect.ORACLE_REF,
                "scope": collect.ORACLE_SCOPE,
                "captureClockMs": collect.ORACLE_CLOCK,
                "fixtureManifestSha256": manifest["sha256"],
                "cases": [
                    {
                        "caseId": lane,
                        "status": 200,
                        "truncations": [False],
                        "rawUsage": {"completion_tokens": 3},
                        "wire": wire,
                    }
                ],
            },
        )
        parity = store("parity.json", {"goldenReport": golden})
        variant = "go-" + mode + "-replay"
        plan = {
            "schemaVersion": 1,
            "environment": "isolated-local-replay",
            "fixtures": manifest,
            "review": {"parity": parity},
            "rounds": 3,
            "seed": 42,
            "measureFullMix": False,
            "concurrency": 1,
            "warmupRequests": 1,
            "profile": {"goCoalesceUs": 3000},
            "workload": {lane: {"eligible": True, "requests": 2, "mixCount": 1}},
            "adapters": {
                v: {"ref": "sha256:" + sha, "executable": executable}
                for v in ("slim", "gdoa-coalesced", "go-uds", *collect.KINDS)
            },
        }
        plan_file = store("plan.json", plan)
        job = next(
            j
            for j in collect.jobs(plan, {lane: case}, 3, 42, plan_file["sha256"])
            if j["variant"] == variant
        )
        job_file = store("job.json", job)
        trace = {
            "bytes": 8,
            "sha256": parts["upstream"]["sha256"],
            "callSizes": [1, 4, 3],
            "completeSegments": 2,
            "eof": True,
        }

        def report(i):
            row = {
                "schemaVersion": 1,
                "kind": collect.REPLAY_KIND,
                "jobSha256": job_file["sha256"],
                "workerExecutableSha256": sha,
                "case": lane,
                "mode": mode,
                "transport": collect.KINDS[variant][1],
                "coalesceUs": 3000,
                "fixtureManifestSha256": manifest["sha256"],
                "goldenReportSha256": golden["sha256"],
                "goldenWireSha256": wire["sha256"],
                "actualSseSha256": wire["sha256"],
                "actualSseBytes": wire["bytes"],
                **{f"{k}Sha256": v["sha256"] for k, v in parts.items()},
                "pipelineReads": dict(trace),
                "stats": {
                    "usageSource": "reported",
                    "rawUsage": {"completion_tokens": 3},
                    "terminal": "eof",
                    "truncated": False,
                },
                "sample": {
                    "id": f"sample-{i}",
                    "case": lane,
                    "success": True,
                    "semanticMatch": True,
                    "status": 200,
                    "usageSource": "reported",
                    "outputTokens": 3,
                    "upstreamChunks": 2,
                    "ttftUs": 3,
                    "e2eUs": 10,
                },
            }
            if mode == "uds":
                row.update(
                    socketIngressWrites=dict(trace),
                    socketClientReadSizes=[wire["bytes"]],
                )
            return row

        def aggregate(change=lambda _: None):
            first = report(1)
            change(first)
            index = {
                "schemaVersion": 1,
                "jobSha256": job_file["sha256"],
                "reports": [store("r1.json", first), store("r2.json", report(2))],
            }
            store("index.json", index)
            return collect.collect(
                root / "plan.json", root / "job.json", root / "index.json"
            )

        return aggregate

    def test_pure_and_uds(self):
        for mode in ("pure", "uds"):
            with self.subTest(mode=mode):
                result = self.stage(mode)()
                self.assertEqual(
                    result["kind"], "unreviewed-replay-components-not-gate-observation"
                )
                self.assertEqual(len(result["clientSamples"]["requests"]), 2)
                self.assertEqual(result["ipcTrace"] is not None, mode == "uds")
                self.assertNotIn("isolationProof", result)

    def test_refuses_mismatched_components(self):
        aggregate = self.stage("uds")
        for label, change in {
            "job": lambda row: row.update(jobSha256="f" * 64),
            "executable": lambda row: row.update(workerExecutableSha256="f" * 64),
            "oracle": lambda row: row.update(goldenWireSha256="f" * 64),
            "usage": lambda row: row["stats"]["rawUsage"].update(completion_tokens=2),
            "segmentation": lambda row: row["pipelineReads"].update(callSizes=[4, 4]),
            "ipc": lambda row: row.update(socketClientReadSizes=[1]),
            "duplicate request": lambda row: row["sample"].update(id="sample-2"),
        }.items():
            with self.subTest(label=label), self.assertRaises(ValueError):
                aggregate(change)

    def test_refuses_pure_ipc(self):
        with self.assertRaises(ValueError):
            self.stage("pure")(lambda row: row.update(socketClientReadSizes=[1]))


if __name__ == "__main__":
    unittest.main()
