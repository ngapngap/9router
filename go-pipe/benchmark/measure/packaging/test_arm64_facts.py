import contextlib
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import arm64_facts as facts


class SourceFactsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.git("init", "-q")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@localhost")
        self.git("config", "commit.gpgsign", "false")
        (self.root / "sample.txt").write_text("sample", encoding="utf-8")
        self.git("add", "sample.txt")
        self.git("commit", "-qm", "synthetic input")
        self.ref = self.git("rev-parse", "HEAD")

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.root), *args], check=True,
                              capture_output=True, text=True).stdout.strip()

    def test_reports_clean_exact_local_source(self):
        self.assertEqual(facts.source_facts(self.root, self.ref), {
            "commit": self.ref, "tree": self.git("rev-parse", "HEAD^{tree}"),
        })
        with self.assertRaisesRegex(ValueError, "HEAD does not match"):
            facts.source_facts(self.root, "0" * 40)

    def test_excluded_ancestor_policy_follows_benchmark_scope(self):
        self.git("commit", "--allow-empty", "-qm", "descendant")
        head = self.git("rev-parse", "HEAD")
        # Benchmark-scope builds (issue #72 owner decision): ancestry with
        # provider-fingerprint commits is allowed because the synthetic
        # fixture corpus cannot trigger the rewrite pass.
        with patch.object(facts, "BLOCKED_ANCESTORS", (self.ref,)), \
             patch.object(facts, "BENCHMARK_SCOPE_OK", True):
            facts.source_facts(self.root, head)
        # Enforcement stays available for production promotion review.
        with patch.object(facts, "BLOCKED_ANCESTORS", (self.ref,)), \
             patch.object(facts, "BENCHMARK_SCOPE_OK", False):
            with self.assertRaisesRegex(ValueError, "excluded ancestry"):
                facts.source_facts(self.root, head)

    def test_rejects_ignored_or_hidden_file(self):
        (self.root / ".git" / "info" / "exclude").write_text("ignored.txt\n", encoding="utf-8")
        ignored = self.root / "ignored.txt"
        ignored.write_text("not a build input", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "ignored files"):
            facts.source_facts(self.root, self.ref)
        ignored.unlink()
        self.git("update-index", "--assume-unchanged", "sample.txt")
        with self.assertRaisesRegex(ValueError, "hidden"):
            facts.source_facts(self.root, self.ref)


class PackageFactsTests(unittest.TestCase):
    def test_rejects_non_elf_even_if_named_arm64(self):
        with tempfile.TemporaryDirectory() as temp:
            stage = Path(temp).resolve()
            path = stage / "node-linux-arm64"
            path.write_text("not a binary", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "not little-endian ELF64"):
                facts.read_fact(path, elf=True)
            for name in ["../node", "a/../node", "./node", "a//node", "a\\node", "/root/node", "C:node"]:
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, "canonical"):
                    facts.regular_path(stage, name)

    def test_plain_content_facts_are_deterministic(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "ordinary.js"
            path.write_bytes(b"export {};\n")
            first = facts.read_fact(path)
            self.assertEqual(first, facts.read_fact(path))
            self.assertEqual(first["bytes"], 11)
            self.assertEqual(len(first["sha256"]), 64)

    def test_failure_has_no_stdout_document(self):
        with tempfile.TemporaryDirectory() as temp:
            stdout, stderr = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = facts.main(["--variant", "slim", "--source", temp, "--stage", temp,
                                   "--ref", "0" * 40, "--entrypoint", "app.mjs", "--node", "node",
                                   "--frozen-inputs", "frozen.json"])
            self.assertEqual(code, 2)
            self.assertEqual(stdout.getvalue(), "")
            self.assertIn("disjoint", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
