"""Static test cases for machine evidence parsers (not measurement fixtures)."""

import json
import tempfile
import unittest
from pathlib import Path

import gate
from golden_evidence import (
    GO_PACKAGE,
    GO_TEST,
    done_lines,
    verify_done_output,
    verify_go,
    verify_node,
)
from runtime_evidence import read_hierarchy, read_workers


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.binding = "PIPE_GOLDEN_BIND approved-metadata=unit-test"

    def write(self, path, text):
        file = self.root / path
        file.write_bytes(text.encode("utf-8"))
        return {"file": path, "sha256": gate.sha_file(file)}

    def go_result(self, case="pass", binding=None, truncate=False):
        def event(action, name=None, **kwargs):
            return {
                "Package": GO_PACKAGE,
                "Action": action,
                **({"Test": name} if name else {}),
                **kwargs,
            }

        binding = self.binding if binding is None else binding
        status = "fail" if case == "fail" else "pass"
        events = [
            event("start"),
            event("run", GO_TEST),
            event("run", f"{GO_TEST}/case"),
            event(case, f"{GO_TEST}/case"),
            event("output", GO_TEST, Output=f"    golden_test.go:23: {binding}\n"),
            event(status, GO_TEST),
            event(status),
        ]
        if truncate:
            events.pop()
        self.write("go-test.jsonl", "\n".join(map(json.dumps, events)))
        return verify_go(
            self.root / "go-test.jsonl",
            {"case"},
            self.binding,
            gate.decode_json,
            gate.require,
        )

    def test_dedicated_result_reports_pass_and_failure(self):
        self.assertEqual(self.go_result(), (1, "pass"))
        self.assertEqual(self.go_result("fail"), (0, "fail"))

    def test_dedicated_result_rejects_skip_partial_or_wrong_binding(self):
        for options, message in (
            ({"case": "skip"}, "skipped"),
            ({"truncate": True}, "incomplete"),
            ({"binding": self.binding + "-mismatch"}, "wrong machine evidence binding"),
        ):
            with (
                self.subTest(options=options),
                self.assertRaisesRegex(gate.Invalid, message),
            ):
                self.go_result(**options)

    def test_node_done_witness_requires_one_exact_wire_sentinel(self):
        path = self.root / "node.sse"
        self.write("node.sse", "data: [DONE]\n\ndata: [DONE]\n\n")
        self.assertEqual(len(done_lines(path)), 2)
        with self.assertRaisesRegex(gate.Invalid, "exactly preserve one"):
            verify_done_output(path, gate.require)
        self.write("node.sse", "data:[DONE]\n\n")
        with self.assertRaisesRegex(gate.Invalid, "exactly preserve one"):
            verify_done_output(path, gate.require)
        self.write("node.sse", "data: [DONE]\n\n")
        verify_done_output(path, gate.require)

    def test_historical_node_oracle_is_rejected_before_its_receipt(self):
        historical = "f8e2f10622151c30a19ab53e4111f8b6b3daab6b"
        case = {"schemaVersion": 1, "sourceRef": historical}
        report = self.write("goldens.json", json.dumps(case))
        with self.assertRaisesRegex(gate.Invalid, "source pin"):
            verify_node(
                self.root,
                {"goldenReport": report},
                {},
                "",
                gate.artifact,
                gate.read_json,
                gate.require,
            )

    def test_parent_cgroup_tighter_than_equal_leaf_is_not_comparable(self):
        leaf_quota = self.write("leaf-cpu.max", "50000 100000\n")
        parent_quota = self.write("parent-cpu.max", "25000 100000\n")
        memory = self.write("memory.max", "1048576\n")
        cpus = self.write("cpuset.cpus.effective", "0\n")
        payload = {
            "schemaVersion": 1,
            "servingCgroup": "/isolated/serving",
            "ancestors": [
                {"path": "/", "cpuMax": None, "memoryMax": None, "cpuset": cpus},
                {
                    "path": "/isolated",
                    "cpuMax": parent_quota,
                    "memoryMax": memory,
                    "cpuset": cpus,
                },
                {
                    "path": "/isolated/serving",
                    "cpuMax": leaf_quota,
                    "memoryMax": memory,
                    "cpuset": cpus,
                },
            ],
        }
        desc = self.write("hierarchy.json", json.dumps(payload))
        profile = {"cpuMax": "50000 100000", "cpuset": "0", "memoryMax": "1048576"}
        with self.assertRaisesRegex(gate.Invalid, "ancestor quota"):
            read_hierarchy(
                self.root, desc, profile, gate.artifact, gate.read_json, gate.require
            )

    def test_go_only_replay_cannot_claim_go_plus_node_scope(self):
        proc_group = self.write("proc-cgroup", "0::/serving\n")
        payload = {
            "schemaVersion": 1,
            "workers": [
                {
                    "pid": 3,
                    "role": "go",
                    "binarySha256": "0" * 64,
                    "procCgroup": proc_group,
                },
            ],
        }
        desc = self.write("workers.json", json.dumps(payload))
        with self.assertRaisesRegex(gate.Invalid, "incomplete serving worker roles"):
            read_workers(
                self.root,
                desc,
                "/serving",
                {"go", "node"},
                gate.artifact,
                gate.read_json,
                gate.require,
            )


if __name__ == "__main__":
    unittest.main()
