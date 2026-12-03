"""Client contract tests: no real sockets, fixtures, workers, or measurements."""

import json
import unittest
from itertools import count
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, patch

from adapter import client


def job():
    return {
        "case": "__mix__",
        "variant": "go-uds",
        "round": 1,
        "scope": "full-request",
        "seed": 72,
        "counts": {"direct": 3, "queue": 2},
        "concurrency": 2,
        "warmupRequests": 7,
    }


def fixtures():
    return {
        "direct": client._Fixture(
            "autoclaw-direct",
            b'{"stream":true}',
            "a" * 64,
            (3, 7),
            200,
            "text/event-stream",
            [
                ("", {"choices": [{"delta": {"content": "Hi"}}]}),
                ("", "[DONE]"),
            ],
            "reported",
            3,
            {"completion_tokens": 3, "prompt_tokens": 7},
        ),
        "queue": client._Fixture(
            "autoclaw-direct",
            b'{"stream":true}',
            "b" * 64,
            (5,),
            429,
            "application/json",
            {"error": {"code": "queue"}},
            "none",
            None,
            None,
        ),
    }


class ClientContract(unittest.TestCase):
    def setUp(self):
        self.fixtures = fixtures()
        self.client = client.FixtureClient(job(), self.fixtures)

    def test_seeded_plan_is_independent_of_variant_and_map_order(self):
        j = {**job(), "variant": "slim", "counts": {"queue": 2, "direct": 3}}
        other = client.FixtureClient(j, self.fixtures)
        measured = list(self.client.schedule("measured").values())
        self.assertEqual(measured, list(other.schedule("measured").values()))
        self.assertEqual(
            measured + measured[:2], list(self.client.schedule("warmup").values())
        )
        self.assertFalse(
            self.client.schedule("warmup").keys()
            & self.client.schedule("measured").keys()
        )
        self.assertEqual({"direct": 3, "queue": 2}, dict(client.Counter(measured)))

    def test_fixture_client_rejects_replay_unsafe_credential_or_target(self):
        with self.assertRaisesRegex(client.ClientError, "response-replay"):
            client.prepare(None, {}, {"scope": "response-replay"}, {})
        for port, token in (
            ("localhost", "benchmark-fixture-" + "1" * 32),
            (80, "ordinary-token"),
        ):
            with self.assertRaises(client.ClientError):
                self.client.run_phase(
                    port, token, phase="measured", job_timeout_seconds=1
                )

    def test_parser_times_first_complete_semantic_frame_not_role_or_heartbeat(self):
        stream = client._SSE()
        stream.feed(
            b': heartbeat\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
            1,
        )
        stream.feed(b'data: {"choices":[{"delta":{"content":"caf\xc3', 2)
        stream.feed(b'\xa9"}}]}\n', 3)
        self.assertIsNone(stream.first_ns)
        stream.feed(b"\ndata: [DONE]\n\n", 4)
        self.assertEqual(4, stream.first_ns)
        self.assertEqual("[DONE]", stream.finish()[-1][1])

    def test_parser_checks_tool_argument_delta_and_ordered_terminal(self):
        stream = client._SSE()
        stream.feed(
            b"event: response.function_call_arguments.delta\n"
            b'data: {"delta":"{}"}\n\ndata: [DONE]\n\n',
            8,
        )
        self.assertEqual(8, stream.first_ns)
        with self.assertRaisesRegex(client.ClientError, "after DONE"):
            stream.feed(b"data: [DONE]\n\n", 9)
        truncated = client._SSE()
        truncated.feed(b'data: {"value":true}\n', 1)
        with self.assertRaisesRegex(client.ClientError, "incomplete"):
            truncated.finish()

    def test_normalizes_only_current_consistent_generated_responses_clock(self):
        def frames(clock, identity="resp_stable"):
            return [
                (event, {"response": {"id": identity, "created_at": clock}})
                for event in ("response.created", "response.completed")
            ]

        golden = client._clock_fields(frames(10), 10, 10)
        self.assertTrue(
            client._same_frames(golden, client._clock_fields(frames(20), 19, 21))
        )
        self.assertFalse(
            client._same_frames(
                golden, client._clock_fields(frames(20, "drift"), 20, 20)
            )
        )
        with self.assertRaisesRegex(client.ClientError, "inconsistent"):
            client._clock_fields(frames(20)[:1] + frames(21)[1:], 19, 21)
        self.assertFalse(client._equal({"amount": True}, {"amount": 1}))
        self.assertFalse(
            client._equal(client._json("0.000000000000000000001"), client._json("0"))
        )

    def test_disconnected_terminal_normalizes_only_a_generated_error_id(self):
        def frames(clock, message):
            return [
                ("response.created", {"response": {"id": "same", "created_at": clock}}),
                (
                    "response.failed",
                    {
                        "response": {
                            "id": f"resp_{clock * 1000}",
                            "error": {
                                "code": "stream_disconnected",
                                "message": message,
                            },
                        }
                    },
                ),
            ]

        golden = client._clock_fields(
            frames(1_700_000_000, "truncated"), 1_700_000_000, 1_700_000_000
        )
        actual = client._clock_fields(
            frames(1_760_000_000, "truncated"), 1_760_000_000, 1_760_000_000
        )
        changed = client._clock_fields(
            frames(1_760_000_000, "different"), 1_760_000_000, 1_760_000_000
        )
        self.assertTrue(client._same_frames(golden, actual))
        self.assertFalse(client._same_frames(golden, changed))

    def response(self, case, body, *, encoding=None):
        fixture = self.fixtures[case]

        class Response:
            status = fixture.status
            length = len(body)
            chunked = False
            headers = http_headers(fixture.media, len(body), encoding)

            def __enter__(self):
                return self

            def __exit__(self, *unused):
                return False

            def getheader(self, name):
                return self.headers.get_all(name)[0]

            def read1(self, n):
                start = len(body) - self.length
                amount = min(n, self.length, 17)
                self.length -= amount
                return body[start : start + amount]

        return Response()

    def fetch(self, case, body):
        conn = MagicMock()
        conn.sock.getpeername.return_value = ("127.0.0.1", 19876)
        conn.getresponse.return_value = self.response(case, body)
        # The mocked I/O can finish within a single platform clock tick.
        clock = count(1_000_000, 1_000)
        deadline = 2_001_000_000
        with (
            patch.object(client, "monotonic_ns", side_effect=clock),
            patch.object(client, "_Loopback", return_value=conn) as open_connection,
        ):
            result = client._request(
                19876,
                "benchmark-fixture-" + "1" * 32,
                "id",
                case,
                "measured",
                self.fixtures[case],
                deadline,
            )
        self.assertEqual(("127.0.0.1", 19876), open_connection.call_args.args)
        args, kwargs = conn.request.call_args
        self.assertEqual(("POST", "/v1/chat/completions"), args)
        self.assertEqual(self.fixtures[case].request, kwargs["body"])
        self.assertEqual("id", kwargs["headers"]["X-Benchmark-Request-Id"])
        self.assertEqual("identity", kwargs["headers"]["Accept-Encoding"])
        return result

    def test_fake_stream_and_refusal_have_honest_timings_and_strict_parity(self):
        sample = self.fetch(
            "direct",
            b'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n',
        )
        self.assertGreater(sample.ttft_us, 0)
        self.assertLessEqual(sample.ttft_us, sample.e2e_us)
        refusal = self.fetch("queue", b'{"error":{"code":"queue"}}')
        self.assertIsNone(refusal.ttft_us)
        self.assertEqual(429, refusal.status)
        with self.assertRaisesRegex(client.ClientError, "refusal differs"):
            self.fetch("queue", b'{"error":{"code":"wrong"}}')

    def evidence(self):
        measured = self.client.schedule("measured")
        pending, writes, reads, accounting = [], [], [], []
        for phase in client.PHASES:
            for i, case in self.client.schedule(phase).items():
                f = self.fixtures[case]
                common = {"id": i, "case": case, "route": f.route}
                chunks = {**common, "upstreamSha256": f.upstream_sha}
                writes.append({**chunks, "phase": phase, "writeSizes": list(f.sizes)})
                if i in measured:
                    reads.append({**chunks, "readSizes": list(f.sizes)})
                    accounting.append(
                        {
                            **common,
                            "rawUsage": f.raw_usage,
                            "outcome": "committed" if f.raw_usage else "no-write",
                            "transactionId": "sqlite-batch" if f.raw_usage else None,
                        }
                    )
                    pending.append(
                        client.Pending(
                            i, case, phase, f.status, 100, 80 if f.raw_usage else None
                        )
                    )
        bound = {"job": self.client.job, "schemaVersion": 1}
        return pending, [
            {**bound, "source": "fixture-upstream-writes", "requests": writes},
            {
                **bound,
                "source": "database",
                "phase": "measured",
                "requests": accounting,
            },
            {
                **bound,
                "source": "serving-upstream-reads",
                "phase": "measured",
                "requests": reads,
            },
        ]

    def write(self, root, docs):
        refs = []
        for i, d in enumerate(docs):
            file = f"trace-{i}.json"
            raw = json.dumps(d).encode()
            (root / file).write_bytes(raw)
            refs.append(
                {"file": file, "sha256": sha256(raw).hexdigest(), "bytes": len(raw)}
            )
        return refs

    def test_finish_requires_persisted_raw_usage_and_observed_chunks(self):
        pending, docs = self.evidence()
        with TemporaryDirectory() as directory:
            root = Path(directory)
            descriptor = self.client.finish(root, pending, *self.write(root, docs))
            data = json.loads((root / descriptor["file"]).read_bytes())
            self.assertEqual(len(pending), len(data["requests"]))
            for sample in data["requests"]:
                fixture = self.fixtures[sample["case"]]
                self.assertEqual(len(fixture.sizes), sample["upstreamChunks"])
                self.assertEqual(fixture.output_tokens, sample["outputTokens"])
            self.assertIn("durableAccounting", data["witnesses"])

    def test_missing_diagnostic_or_mutated_trace_cannot_publish(self):
        for mutation in (
            "read order",
            "raw cushion",
            "diagnostic only",
            "duplicated ID",
            "missing warmup",
        ):
            with TemporaryDirectory() as directory, self.subTest(mutation=mutation):
                root = Path(directory)
                pending, docs = self.evidence()
                if mutation == "read order":
                    next(r for r in docs[2]["requests"] if r["case"] == "direct")[
                        "readSizes"
                    ].reverse()
                elif mutation == "raw cushion":
                    item = next(r for r in docs[1]["requests"] if r["case"] == "direct")
                    item["rawUsage"] = {**item["rawUsage"], "completion_tokens": 5}
                elif mutation == "diagnostic only":
                    docs[0]["source"] = "synthetic-loopback-writes"
                elif mutation == "duplicated ID":
                    docs[1]["requests"].append(docs[1]["requests"][0])
                else:
                    docs[0]["requests"].pop(0)
                with self.assertRaises(client.ClientError):
                    self.client.finish(root, pending, *self.write(root, docs))
                self.assertFalse((root / "client-samples.json").exists())


def http_headers(content_type, length, encoding):
    from email.message import Message

    headers = Message()
    headers["Content-Type"] = content_type
    headers["Content-Length"] = str(length)
    if encoding is not None:
        headers["Content-Encoding"] = encoding
    return headers
