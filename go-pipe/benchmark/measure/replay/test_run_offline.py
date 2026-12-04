import importlib.util
import json
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "offline_replay", Path(__file__).with_name("run-offline.py")
)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class OfflineRunnerTests(unittest.TestCase):
    def test_fixture_is_public_deterministic_and_split(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = Path(tmp) / "first"
            second = Path(tmp) / "second"
            hashes, segments, wire_len = runner.fixtures(first)
            self.assertEqual((hashes, segments, wire_len), runner.fixtures(second))
            upstream = (first / "input.sse").read_bytes()
            self.assertEqual(sum(segments), len(upstream))
            with self.assertRaises(UnicodeDecodeError):
                upstream[: segments[0]].decode("utf-8")
            oracle = json.loads((first / "synthetic-oracle.json").read_bytes())
            self.assertIs(oracle["syntheticOracleNotNodeCapture"], True)
            self.assertNotIn("regressions", oracle)

    def test_ingress_rejects_crossing_partial_and_wrong_hash(self):
        pin = "a" * 64
        observed = {
            "bytes": 8,
            "sha256": pin,
            "completeSegments": 2,
            "eof": False,
            "callSizes": [1, 4, 3],
        }
        runner.ingress(observed, [5, 3], pin)
        for edited in (
            {"callSizes": [4, 4]},
            {"callSizes": [5, 2]},
            {"sha256": "b" * 64},
            {"completeSegments": True},
        ):
            with self.subTest(edited=edited), self.assertRaises(ValueError):
                runner.ingress({**observed, **edited}, [5, 3], pin)

    def test_strict_report_and_ipc_pins(self):
        pin = "a" * 64
        common = {"upstreamSha256": pin, "goldenWireSha256": pin}
        pids = {"clientPid": 20, "servingPid": 21}
        transfer = {
            "bytes": 8,
            "sha256": pin,
            "completeSegments": 2,
            "eof": False,
            "callSizes": [5, 3],
        }
        row = {
            **common,
            "schemaVersion": 1,
            "kind": "split-synthetic-replay-not-gate-observation",
            "actualSseSha256": pin,
            "actualSseBytes": 10,
            "sample": {
                "id": "seq-2",
                "case": runner.CASE,
                "success": True,
                "semanticMatch": True,
                "status": 200,
                "usageSource": "reported",
                "outputTokens": runner.RAW["completion_tokens"],
                "upstreamChunks": 2,
                "ttftUs": 1,
                "e2eUs": 2,
            },
            "stats": {
                "usageSource": "reported",
                "truncated": False,
                "terminal": "eof",
                "rawUsage": runner.RAW,
                "wireUsage": runner.WIRE_USAGE,
            },
            "pipelineReads": transfer,
            "socketIngressWrites": transfer,
            "socketClientReadSizes": [10],
            "split": {
                "sequence": 1,
                "processes": pids,
                "servingSseWrites": {"bytes": 10, "sha256": pin, "callSizes": [2, 8]},
            },
        }

        def check(data):
            return runner.checked_report(
                data, common, [5, 3], 10, "split-uds", pids, 1, 2
            )

        self.assertEqual(check(row), row["sample"])
        for edited in (
            {"actualSseSha256": "b" * 64},
            {"stats": {**row["stats"], "rawUsage": {"completion_tokens": 5}}},
            {
                "split": {
                    **row["split"],
                    "processes": {"clientPid": 20.0, "servingPid": 21},
                }
            },
            {"socketClientReadSizes": [9]},
            {"jobSha256": pin},
        ):
            with self.subTest(edited=edited), self.assertRaises(ValueError):
                check({**row, **edited})

    def test_wrong_elf_pin_refused_before_staging(self):
        machines = {"x86_64": 62, "aarch64": 183}
        machine = machines.get(runner.platform.machine())
        if machine is None:
            self.skipTest("unsupported test architecture")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            elf = root / "fake.elf"
            data = bytearray(64)
            data[:7] = b"\x7fELF\x02\x01\x01"
            runner.struct.pack_into("<HH", data, 16, 2, machine)
            elf.write_bytes(data)
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                runner.stage_worker(
                    Namespace(worker=elf, worker_sha256="f" * 64), root, root
                )
            self.assertFalse((root / "pipereplay").exists())

    def test_elf_refuses_scripts_and_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "script"
            script.write_bytes(b"#!/bin/sh\n#" + b"x" * 80)
            with self.assertRaises(ValueError):
                runner.read_executable(script)
            link = Path(tmp) / "link"
            try:
                link.symlink_to(script)
            except OSError:
                return
            with self.assertRaises(ValueError):
                runner.read_executable(link)


if __name__ == "__main__":
    unittest.main()
