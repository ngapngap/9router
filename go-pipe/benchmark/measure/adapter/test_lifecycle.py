"""Lifecycle unit source. No real worker, endpoint, build, or evidence collector."""

import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location(
    "benchmark_adapter_driver", Path(__file__).with_name("main.py")
)
driver = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(driver)


class LifecycleTests(unittest.TestCase):
    def run_lifecycle(self, fail_operation=None, bad_attestation=False):
        events = []
        schedule = {"warmup": {"w": "lane"}, "measured": {"m": "lane"}}
        job = {"warmupRequests": 1}
        supervisor = Mock()
        client = Mock()
        collector = Mock()
        result_inputs = {
            "observedProfile": "profile",
            "witnesses": {"durableAccounting": "accounting"},
            "metrics": "metrics",
            "isolation": "attestation",
            "mockWrites": "writes",
            "upstreamReads": "reads",
        }
        measurements = {
            "warmupDrainedNs": 10,
            "measuredStartNs": 30,
            "measuredDrainedNs": 40,
        }
        if bad_attestation:
            measurements["measuredDrainedNs"] -= 1

        def mark(name, value=None):
            events.append(name)
            if name == fail_operation:
                raise driver.gate.Invalid("deliberate unit failure")
            return value

        def call(operation, **payload):
            label = f"drain:{payload['phase']}" if operation == "drain" else operation
            if operation == "setup":
                self.assertEqual(payload["schedules"], schedule)
                self.assertRegex(
                    payload["syntheticToken"], "^benchmark-fixture-[0-9a-f]{32}$"
                )
            return mark(label, result_inputs if operation == "collect" else {})

        supervisor.start.side_effect = lambda: mark("start")
        supervisor.call.side_effect = call
        supervisor.shutdown.side_effect = lambda: mark("shutdown")
        supervisor.close.side_effect = lambda: mark("supervisor.close")
        supervisor.remaining.return_value = 2
        client.schedule.side_effect = schedule.__getitem__
        client.run_phase.side_effect = lambda *_args, phase, **_kw: mark(
            f"client:{phase}", [phase]
        )
        client.finish.side_effect = lambda *_: mark("client.finish", "samples")
        collector.begin.side_effect = lambda: mark("before", 20)
        collector.end.side_effect = lambda: mark("after", 50)
        collector.close.side_effect = lambda: mark("collector.close")
        evidence_fields = {
            key: key
            for key in (
                "isolationProof",
                "peakRssBytes",
                "allocatedBytes",
                "phaseCpuUs",
                "metricMethods",
            )
        }
        collector.finish.side_effect = lambda *_args, **_kw: mark(
            "collector.finish", evidence_fields
        )
        with tempfile.TemporaryDirectory() as temporary:
            leaf = Path(temporary)
            (leaf / "cgroup.procs").write_text("", encoding="ascii")
            args = (
                client,
                supervisor,
                lambda *_: collector,
                leaf,
                job,
                {"cgroup": str(leaf)},
            )
            with (
                patch.object(driver, "check_roster", return_value=(8976, {}, set())),
                patch.object(driver.time, "monotonic_ns", side_effect=[10, 30, 40]),
                patch.object(
                    driver,
                    "read_timing_witness",
                    side_effect=lambda _root, desc: {
                        "attestation": measurements,
                        "metrics": {"startNs": 25, "endNs": 45},
                    }[desc],
                ),
            ):
                if fail_operation or bad_attestation:
                    with self.assertRaises(driver.gate.Invalid):
                        driver.lifecycle(*args)
                else:
                    self.assertEqual(
                        driver.lifecycle(*args),
                        {"job": job, "clientSamples": "samples", **evidence_fields},
                    )
                    collector.finish.assert_called_once_with(
                        "profile",
                        result_inputs["witnesses"],
                        "metrics",
                        "attestation",
                        request_ids={"m": "lane"},
                    )
            self.assertFalse((leaf / "observation.json").exists())
        return events

    def test_drain_and_capture_order(self):
        self.assertEqual(
            self.run_lifecycle(),
            [
                "start",
                "setup",
                "client:warmup",
                "drain:warmup",
                "before",
                "begin-measured",
                "client:measured",
                "drain:measured",
                "end-measured",
                "after",
                "collect",
                "client.finish",
                "collector.finish",
                "shutdown",
                "collector.close",
                "supervisor.close",
            ],
        )

    def test_no_post_window_or_publication_when_measured_drain_fails(self):
        trace = self.run_lifecycle(fail_operation="drain:measured")
        self.assertNotIn("after", trace)
        self.assertNotIn("collector.finish", trace)
        self.assertEqual(trace[-2:], ["collector.close", "supervisor.close"])

    def test_attestation_cannot_shift_window(self):
        trace = self.run_lifecycle(bad_attestation=True)
        self.assertNotIn("client.finish", trace)
        self.assertEqual(trace[-2:], ["collector.close", "supervisor.close"])

    @unittest.skipUnless(driver.sys.platform == "linux", "uses Linux file-open flags")
    def test_runtime_json_hashes_consumed_bytes_and_caps_size(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "timing.json"
            raw = b'{"startNs":12}'
            path.write_bytes(raw)
            digest = driver.hashlib.sha256(raw).hexdigest()
            desc = {"file": path.name, "bytes": len(raw), "sha256": digest}
            self.assertEqual(
                driver.read_timing_witness(path.parent, desc), {"startNs": 12}
            )
            with self.assertRaises(driver.gate.Invalid):
                driver.read_runtime_json(path, limit=len(raw) - 1)
            path.write_bytes(raw.replace(b"12", b"13"))
            with self.assertRaises(driver.gate.Invalid):
                driver.read_timing_witness(path.parent, desc)

    def test_publish_once(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "observation.json"
            driver.write_json(path, {"initial": True})
            with self.assertRaises(FileExistsError):
                driver.write_json(path, {"overwrite": True})
            self.assertEqual(driver.gate.read_json(path), {"initial": True})
            self.assertEqual(list(path.parent.iterdir()), [path])


if __name__ == "__main__":
    unittest.main()
