"""Source-only unit tests; no real process, cgroup, or benchmark is launched."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import evidence


class KernelParsing(unittest.TestCase):
    def test_cpu_uses_deltas_and_bounded_rounding(self):
        before = evidence._counters(b"usage_usec 800\nuser_usec 700\nsystem_usec 100\n")
        after = evidence._counters(b"usage_usec 812\nuser_usec 709\nsystem_usec 101\n")
        self.assertEqual(evidence._cpu_delta(before, after), 10)
        for broken in (dict(after, usage_usec=813), dict(after, user_usec=699), {}):
            with self.subTest(broken=broken), self.assertRaises(evidence.EvidenceError):
                evidence._cpu_delta(before, broken)
        with self.assertRaises(evidence.EvidenceError):
            evidence._counters(b"usage_usec 2\nusage_usec 3\n")

    def test_tighter_ancestor_and_affinity_escape_fail(self):
        profile = {"cpuMax": "10000 10000", "memoryMax": "1000", "cpuset": "0-2"}
        hierarchy = [
            {"cpuset": b"0-7\n"},
            {"cpuset": b"0-3\n", "cpuMax": b"max 100000\n", "memoryMax": b"2000\n"},
            {"cpuset": b"0-2\n", "cpuMax": b"10000 10000\n", "memoryMax": b"1000\n"},
        ]
        evidence._hierarchy_limits(hierarchy, profile)
        for controls in (
            {"cpuMax": b"9999 10000\n"},
            {"memoryMax": b"999\n"},
            {"cpuset": b"2-3\n"},
        ):
            with (
                self.subTest(controls=controls),
                self.assertRaises(evidence.EvidenceError),
            ):
                evidence._hierarchy_limits(
                    [hierarchy[0], dict(hierarchy[1], **controls), hierarchy[2]],
                    profile,
                )

    def test_partial_hierarchy_mount_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            proc = Path(root) / "proc"
            cg = Path(root) / "cgroup"
            (proc / "self").mkdir(parents=True)
            cg.mkdir()
            path = proc / "self" / "mountinfo"
            path.write_text(
                f"33 22 0:8 /delegated {cg} rw - cgroup2 cgroup rw\n", encoding="utf-8"
            )
            with (
                patch.object(evidence, "_PROC", proc),
                patch.object(evidence, "_CGROUP", cg),
            ):
                with self.assertRaisesRegex(evidence.EvidenceError, "full cgroup"):
                    evidence._visible_cgroup_mount()
                path.write_text(
                    f"33 22 0:8 / {cg} rw - cgroup2 cgroup rw\n", encoding="utf-8"
                )
                self.assertEqual(
                    evidence._visible_cgroup_mount(), ("33", "0:8", "/", "cgroup2")
                )
                (cg / "cpu.max").touch()
                with self.assertRaisesRegex(
                    evidence.EvidenceError, "hide real ancestors"
                ):
                    evidence._visible_cgroup_mount()


class ObserverValidation(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.collector = evidence.Collector.__new__(evidence.Collector)
        self.collector.run_dir = Path(self.temp.name).resolve()
        self.collector.kernel = self.collector.run_dir / "kernel"
        self.collector.kernel.mkdir()
        self.collector.job = {
            "scope": "full-request",
            "variant": "go-uds",
            "counts": {"case": 1},
        }
        self.collector.workers = {123: ("node", "a" * 64), 124: ("go", "b" * 64)}
        self.collector._claimed = set()

    def descriptor(self, filename, obj):
        raw = evidence._encoding(obj)
        (self.collector.run_dir / filename).write_bytes(raw)
        return {"file": filename, "sha256": evidence._sha(raw), "bytes": len(raw)}

    def envelope(self, name, **fields):
        return self.descriptor(
            name + ".json",
            {"schemaVersion": 1, "job": self.collector.job, "source": name, **fields},
        )

    def witnesses(self, *, go_pid=124, request="id", outcome="committed"):
        base = {"id": "id", "case": "case", "route": "fixture-route"}
        return {
            "requestPolicy": self.envelope(
                "serving-policy",
                phase="measured",
                requests=[dict(base, decision="allow")],
            ),
            "durableAccounting": self.envelope(
                "database",
                phase="measured",
                requests=[
                    dict(
                        base,
                        id=request,
                        transactionId="tx-5",
                        outcome=outcome,
                        rawUsage={"completion_tokens": 1},
                    )
                ],
            ),
            "ipcTrace": self.envelope(
                "worker-af-unix",
                phase="measured",
                requests=[
                    dict(
                        base, goPid=go_pid, nodePid=123, sentFrames=1, receivedFrames=2
                    )
                ],
            ),
        }

    def test_accepts_only_matching_independent_witnesses(self):
        self.collector._traces(self.witnesses(), {"id": "case"})

    def test_distinct_request_ids_can_share_durable_transaction(self):
        witnesses = self.witnesses()
        for desc in witnesses.values():
            raw = (self.collector.run_dir / desc["file"]).read_bytes()
            witness = evidence._json(raw)
            witness["requests"].append(dict(witness["requests"][0], id="second"))
            desc.update(self.descriptor(desc["file"], witness))
        self.collector._traces(witnesses, {"id": "case", "second": "case"})

    def test_source_evidence_size_is_bounded_before_read(self):
        desc = self.descriptor("oversized.json", {"data": "a" * 32})
        with (
            patch.object(evidence, "_MAX_OBSERVATION_BYTES", 16),
            self.assertRaisesRegex(evidence.EvidenceError, "source evidence size"),
        ):
            self.collector._input(desc)

    def test_rejects_wrong_peer_request_and_no_write_with_usage(self):
        for fields in (
            {"go_pid": 123},
            {"request": "unrelated"},
            {"outcome": "no-write"},
        ):
            self.collector._claimed.clear()
            with self.subTest(fields=fields), self.assertRaises(evidence.EvidenceError):
                self.collector._traces(self.witnesses(**fields), {"id": "case"})

    def test_rejects_reused_file_or_off_window_metrics(self):
        self.collector.start_ns = 100
        self.collector.end_ns = 500
        desc = self.envelope(
            "worker-instrumentation", startNs=250, endNs=450, workers=[]
        )
        with self.assertRaisesRegex(evidence.EvidenceError, "does not enclose"):
            self.collector._metrics(
                desc, {"measuredStartNs": 200, "measuredDrainedNs": 300}
            )
        with self.assertRaisesRegex(evidence.EvidenceError, "reuse"):
            self.collector._input(desc)

    def test_metrics_do_not_fill_unobserved_cpu_into_named_phases(self):
        self.collector.start_ns = 100
        self.collector.end_ns = 500
        self.collector.total_cpu = 30
        self.collector._rss_samples = [
            {"startNs": 150, "endNs": 250, "rssBytes": {123: 4096, 124: 8192}}
        ]
        before = dict.fromkeys(evidence._PHASES, 0)
        rows = [
            {
                "pid": pid,
                "allocations": {"method": "test counter", "before": 5, "after": 8},
                "phaseCpuUs": {
                    "method": "test counter",
                    "before": before,
                    "after": dict(before, request=3, response=2, ipc=1),
                },
            }
            for pid in (123, 124)
        ]
        desc = self.envelope(
            "worker-instrumentation", startNs=120, endNs=400, workers=rows
        )
        value, _ = self.collector._metrics(
            desc, {"measuredStartNs": 200, "measuredDrainedNs": 300}
        )
        self.assertEqual(
            value["phaseCpuUs"], {"request": 6, "response": 4, "ipc": 2, "other": 18}
        )
        self.assertEqual(value["allocatedBytes"], 6)
        self.assertEqual(value["peakRssBytes"], 12288)
