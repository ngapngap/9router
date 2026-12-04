import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

ALL_IN_ONE = Path(__file__).resolve().parent
MEASURE = ALL_IN_ONE.parent
for p in (str(MEASURE), str(ALL_IN_ONE)):
    if p not in sys.path:
        sys.path.insert(0, p)

import gate
from adapter import client as adapter_client
import prepare_replay_plan as prep


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _write_desc(root: Path, rel: str, obj=None, raw: bytes | None = None):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    data = raw if raw is not None else (json.dumps(obj, indent=1) + "\n").encode("utf-8")
    path.write_bytes(data)
    return {"file": rel, "sha256": _sha(data), "bytes": len(data)}


class PrepareReplayPlanTest(unittest.TestCase):
    def _build_source_root(self, root: Path):
        profiles = {
            "traffic": {
                "kind": "profile-traffic",
                "lanes": {"short": {"mixCount": 60}},
                "concurrency": 4,
            },
            "logging": {"kind": "profile-logging", "disposable": True},
            "db": {"kind": "profile-db", "disposableDataDir": True},
            "policy": {"kind": "profile-policy", "routing": "direct-only"},
            "host": {"kind": "profile-host", "arch": "aarch64", "cpus": 4, "isolated": True},
        }
        prof_descs = {k: _write_desc(root, f"profile/{k}.json", v) for k, v in profiles.items()}

        # Build valid fixture manifest matching gate.load_plan() requirements,
        # including duplicate-done and queue edge cases like 755ac12a.
        cases = []
        up_bytes = b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'
        dup_bytes = b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\ndata: [DONE]\n\n'
        for cid, route, purpose, usage, tokens, status in (
            ("autoclaw-direct-3000", "autoclaw-direct", "measure", "reported", 3000, 200),
            ("autoclaw-direct-redacted-3000", "autoclaw-direct", "measure", "reported", 10042, 200),
            ("chat-to-responses-3000", "chat-responses", "measure", "reported", 3000, 200),
            ("autoclaw-queue", "autoclaw-direct", "queue", "none", None, 429),
            ("autoclaw-duplicate-done-edge", "autoclaw-direct", "edge", "reported", 2, 200),
            ("autoclaw-tool-alias-edge", "autoclaw-direct", "edge", "reported", 2, 200),
        ):
            raw_up = dup_bytes if cid == "autoclaw-duplicate-done-edge" else up_bytes
            req = _write_desc(root, f"fixtures/{cid}.req.json", {"model": "unit", "stream": True, "messages": []})
            up = _write_desc(root, f"fixtures/{cid}.up.sse", raw=raw_up)
            chunks = _write_desc(root, f"fixtures/{cid}.chunks.json", [len(raw_up)])
            cases.append({
                "id": cid,
                "route": route,
                "origin": "authorized-redacted" if "redacted" in cid else "synthetic",
                "purpose": purpose,
                "expectedStatus": status,
                "usageSource": usage,
                "outputTokens": tokens,
                "promptBytes": 260000,
                "contentFrames": 1,
                "upstreamChunks": 1,
                "request": {"file": f"{cid}.req.json", "sha256": req["sha256"], "bytes": req["bytes"]},
                "upstream": {"file": f"{cid}.up.sse", "sha256": up["sha256"], "bytes": up["bytes"]},
                "chunks": {"file": f"{cid}.chunks.json", "sha256": chunks["sha256"], "bytes": chunks["bytes"]},
            })
        manifest_desc = _write_desc(root, "fixtures/manifest.json", {"schemaVersion": 1, "cases": cases})

        # Create dummy existing approvals/receipts/configs.
        _write_desc(root, "approval.json", {"schemaVersion": 1, "reviewer": "old-approval-must-not-copy"})
        sup_old = _write_desc(root, "bin/old-sup", raw=b"\x7fELF" + b"\x00" * 60)
        wrk_old = _write_desc(root, "bin/old-wrk", raw=b"\x7fELF" + b"\x00" * 60)
        cfg_descs = {}
        adapters = {}
        ref = "git:" + ("a" * 40)
        for v in ("slim", "gdoa-coalesced", "go-uds", "go-pure-replay", "go-uds-replay"):
            brc = _write_desc(root, f"receipts/{v}-build.json", {"schemaVersion": 1, "kind": "reviewed-local-adapter-build"})
            roles = {"node": {"executable": wrk_old, "buildReceipt": brc}} if v in ("slim", "gdoa-coalesced") else {"go": {"executable": wrk_old, "buildReceipt": brc}}
            if v == "go-uds":
                roles["node"] = {"executable": wrk_old, "buildReceipt": brc}
            cfg_descs[v] = _write_desc(root, f"configs/{v}.config.json", {
                "schemaVersion": 1,
                "variant": v,
                "ref": ref,
                "supervisor": sup_old,
                "workers": roles,
                "cgroup": "/sys/fs/cgroup/gate72-serving",
                "modules": {},
            })
            adapters[v] = {
                "ref": ref,
                "args": ["--config", cfg_descs[v]["file"]],
                "executable": {"file": "replay/main.py", "sha256": "0" * 64, "bytes": 1},
            }

        plan = {
            "schemaVersion": 1,
            "environment": "isolated-local-replay",
            "seed": 1,
            "rounds": 3,
            "warmupRequests": 4,
            "concurrency": 4,
            "timeoutSeconds": 60,
            "profile": {
                "nodeCoalesceUs": 3000,
                "goCoalesceUs": 3000,
                "cpuMax": "400000 100000",
                "cpuset": "0-3",
                "memoryMax": "8589934592",
                "trafficSha256": prof_descs["traffic"]["sha256"],
                "loggingSha256": prof_descs["logging"]["sha256"],
                "dbSha256": prof_descs["db"]["sha256"],
                "policySha256": prof_descs["policy"]["sha256"],
                "hostSha256": prof_descs["host"]["sha256"],
            },
            "profileArtifacts": prof_descs,
            "fixtures": manifest_desc,
            # Inject the exact 755ac12a defects here:
            "workload": {
                "autoclaw-direct-3000": {"eligible": True, "requests": 4, "mixCount": 4},
                "autoclaw-direct-redacted-3000": {"eligible": True, "requests": 4, "mixCount": 6},
                "chat-to-responses-3000": {"eligible": True, "requests": 4, "mixCount": 4},
                "autoclaw-queue": {"eligible": False, "requests": 2, "mixCount": 2},
                "autoclaw-duplicate-done-edge": {"eligible": True, "requests": 4, "mixCount": 4},
                "autoclaw-tool-alias-edge": {"eligible": True, "requests": 4, "mixCount": 4},
            },
            "measureFullMix": True,
            "adapters": adapters,
            "adapterRuntimeConfigs": cfg_descs,
            "localApprovalFile": "approval.json",
            "review": {"authenticCase": "autoclaw-direct-redacted-3000"},
        }
        _write_desc(root, "plan.json", plan)

    def test_fixes_755ac12a_defects_and_passes_load_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src = base / "source-root"
            stage = base / "stage-root"
            bins = base / "bins"
            bins.mkdir()
            worker = bins / "gate72-replay-worker-arm64"
            sup = bins / "gate72-replay-supervisor-team-arm64"
            worker.write_bytes(b"\x7fELF-worker")
            sup.write_bytes(b"\x7fELF-supervisor")

            self._build_source_root(src)
            src_plan_before = (src / "plan.json").read_bytes()

            new_ref = "git:" + ("b" * 40)
            summary = prep.prepare_plan(
                source_plan_root=src,
                stage_root=stage,
                worker_bin=worker,
                supervisor_bin=sup,
                integration_ref=new_ref,
            )

            # Original source root untouched.
            self.assertEqual((src / "plan.json").read_bytes(), src_plan_before)
            # Old approval NEVER copied.
            self.assertFalse((stage / "approval.json").exists())
            # Pending review file written outside stage_root with exact hashes.
            pending_file = base / "stage-root.pending-review.json"
            self.assertTrue(pending_file.is_file())
            self.assertEqual(summary["planSha256"], _sha((stage / "plan.json").read_bytes()))
            self.assertEqual(summary["supervisorSha256"], _sha(sup.read_bytes()))
            self.assertEqual(summary["workerSha256"], _sha(worker.read_bytes()))

            # Traffic profile now carries canonical client contract.
            staged_traffic = json.loads((stage / "profile/traffic.json").read_text(encoding="utf-8"))
            self.assertEqual(staged_traffic["client"], adapter_client.TRAFFIC)

            # staged plan validates cleanly through gate.load_plan().
            loaded_plan, _, _, _ = gate.load_plan(stage / "plan.json")
            self.assertNotIn("autoclaw-duplicate-done-edge", loaded_plan["workload"])
            self.assertFalse(loaded_plan["workload"]["autoclaw-tool-alias-edge"]["eligible"])
            self.assertEqual(loaded_plan["workload"]["autoclaw-queue"]["requests"], 4)
            self.assertEqual(loaded_plan["adapters"]["go-pure-replay"]["ref"], new_ref)

            # Refuses overwriting existing stage root.
            with self.assertRaises(FileExistsError):
                prep.prepare_plan(source_plan_root=src, stage_root=stage, worker_bin=worker, supervisor_bin=sup)


if __name__ == "__main__":
    unittest.main()
