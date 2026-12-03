"""Interop test for the diagnostic-only Python mock and Node listener."""

import hashlib
import json
import os
from pathlib import Path
from queue import Queue
import shutil
import subprocess
import tempfile
from threading import Thread
import unittest

if __package__:
    from .fixture_runtime import prepare
else:
    from fixture_runtime import prepare


@unittest.skipUnless(shutil.which("node"), "Node is needed for interop test")
class NodeFixtureInterop(unittest.TestCase):
    def test_actual_python_mock_writes_and_node_reads(self):
        adapter = Path(__file__).resolve().parent
        module = (adapter / "node-fixture-serving.mjs").as_uri()
        with tempfile.TemporaryDirectory(prefix="fixture-interop-") as directory:
            root = Path(directory).resolve()
            os.chmod(root, 0o700)

            def artifact(name, data):
                (root / name).write_bytes(data)
                return {"file": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}

            body = b"data: {\"fixture\":true}\n\ndata: [DONE]\n\n"
            sizes = [1, 2, len(body) - 3]
            case = {"id": "fixture", "origin": "synthetic", "route": "autoclaw-direct",
                    "request": artifact("request.json", b"{}"), "upstream": artifact("upstream.sse", body),
                    "chunks": artifact("chunks.json", json.dumps(sizes).encode()), "upstreamChunks": len(sizes)}
            plan = {"schemaVersion": 1, "environment": "isolated-local-replay",
                    "fixtures": artifact("manifest.json", json.dumps({"schemaVersion": 1, "cases": [case]}).encode())}
            pin = artifact("plan.json", json.dumps(plan).encode())
            job = {"schemaVersion": 1, "scope": "full-request", "planSha256": pin["sha256"],
                   "counts": {"fixture": 1}, "warmupRequests": 1,
                   "fixtureHashes": {"fixture": {k: case[k]["sha256"] for k in ("request", "upstream", "chunks")}}}
            schedules = {"warmup": {"warm": "fixture"}, "measured": {"measured": "fixture"}}
            mock = prepare(root / "plan.json", plan, job, {"fixture": case}, schedules)
            script = f"""
import {{ createInterface }} from 'node:readline';
import {{ request }} from 'node:http';
import {{ startSyntheticNodeFixture }} from {json.dumps(module)};
const token = 'benchmark-fixture-00000000000000000000000000000002';
const options = {json.dumps({"cases": [["fixture", {"origin": "synthetic", "route": case["route"], "bytes": len(body), "sha256": case["upstream"]["sha256"]}]], "schedules": {k: list(v.items()) for k, v in schedules.items()}})};
const fixture = await startSyntheticNodeFixture({{
  upstreamPort: Number(process.argv[1]), syntheticToken: token,
  cases: new Map(options.cases), schedules: {{ warmup: new Map(options.schedules.warmup), measured: new Map(options.schedules.measured) }},
}});
try {{
  for await (const phase of createInterface({{input: process.stdin}})) {{
    if (phase === 'finish') {{ console.log(JSON.stringify(fixture.finish())); break; }}
    const [id] = options.schedules[phase][0];
    fixture.open(phase);
    await new Promise((resolve, reject) => {{
      const req = request({{hostname: '127.0.0.1', port: fixture.port, agent: false,
        method: 'POST', path: '/fixture/v1/diagnostic', headers: {{Authorization: 'Bearer ' + token,
        'Content-Length': '0', Connection: 'close', 'X-Benchmark-Request-Id': id}},
      }}, (res) => {{
        res.on('error', reject);
        res.on('end', () => res.statusCode === 200 ? resolve() : reject(new Error('unexpected status')));
        res.resume();
      }});
      req.on('error', reject);
      req.end();
    }});
    fixture.drain(phase);
    console.log('drained');
  }}
}} finally {{ await fixture.close(); }}
"""
            try:
                env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ}
                with subprocess.Popen([shutil.which("node"), "--input-type=module", "-e", script, str(mock.start())],
                                      cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env) as node:
                    lines = Queue()

                    def read_output():
                        for line in node.stdout:
                            lines.put(line.strip())
                        lines.put(None)

                    reader = Thread(target=read_output, daemon=True)
                    reader.start()
                    try:
                        for phase in schedules:
                            mock.open_phase(phase)
                            node.stdin.write(f"{phase}\n")
                            node.stdin.flush()
                            self.assertEqual(lines.get(timeout=10), "drained")
                            mock.drain(phase)
                        node.stdin.write("finish\n")
                        node.stdin.close()
                        output = lines.get(timeout=10)
                        self.assertEqual(node.wait(timeout=10), 0)
                        self.assertIsNone(lines.get(timeout=10))
                    finally:
                        if node.poll() is None:
                            node.kill()
                            node.wait()
                        reader.join(timeout=10)
                writes = mock.finish(root)
                observed_writes = json.loads((root / writes["file"]).read_bytes())
            finally:
                mock.close()
            observed_reads = json.loads(output)
            self.assertEqual(observed_writes["source"], "synthetic-loopback-writes")
            self.assertEqual(observed_reads["source"], "synthetic-node-diagnostic-reads")
            self.assertEqual(len(observed_reads["requests"]), len(observed_writes["requests"]))
            for read, write in zip(observed_reads["requests"], observed_writes["requests"], strict=True):
                read_sizes = read.pop("readSizes")
                self.assertEqual(write.pop("writeSizes"), sizes)
                self.assertEqual(read, write)
                self.assertTrue(all(n > 0 for n in read_sizes))
                self.assertEqual(sum(read_sizes), len(body))


if __name__ == "__main__":
    unittest.main()
