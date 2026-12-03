"""Full-request fixture HTTP client, for a separately approved local benchmark only.

This module never starts a server or substitutes response replay for a full request.
The caller must supply a vetted serving endpoint and independent observed read and
persistence evidence, and must enforce external egress isolation before calling it.
"""

import http.client
import json
import os
import random
import re
import socket
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
from threading import Timer
from time import monotonic_ns, time_ns

# gate.py is an adjacent standalone script and main.py puts measure/ on sys.path.
import gate
from golden_evidence import ORACLE_CLOCK, ORACLE_REF, ORACLE_SCOPE

ROUTES = {
    "autoclaw-direct": "/v1/chat/completions",
    "chat-responses": "/v1/responses",
}
TRAFFIC = {
    "schemaVersion": 1,
    "arrival": "seeded-fixed-waves-v1",
    "connection": "fresh-http1-loopback",
    "routes": ROUTES,
}
PHASES = ("warmup", "measured")
MAX_BYTES = 16 * 1024 * 1024
MAX_REQUESTS = 100_000
MAX_CONCURRENCY = 256
TOKEN = re.compile(r"benchmark-fixture-[0-9a-f]{32}")
DELTAS = {
    "response.output_text.delta",
    "response.reasoning_text.delta",
    "response.reasoning_summary_text.delta",
    "response.refusal.delta",
    "response.function_call_arguments.delta",
    "response.custom_tool_call_input.delta",
}
CLOCK_EVENTS = {
    "response.created",
    "response.in_progress",
    "response.completed",
    "response.failed",
    "response.incomplete",
}
CLOCK_TOLERANCE_SECONDS = 2


class ClientError(ValueError):
    """Unsupported client profile, failed request, parity, or missing evidence."""


def _check(condition, message):
    if not condition:
        raise ClientError(message)


def _json(text):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            _check(key not in result, "duplicate JSON key")
            result[key] = value
        return result

    def reject(_):
        raise ClientError("non-finite JSON number")

    return json.loads(
        text, object_pairs_hook=unique, parse_float=Decimal, parse_constant=reject
    )


def _equal(left, right):
    """JSON semantic equality without Python's bool == int coercion."""
    if type(left) in (int, Decimal) and type(right) in (int, Decimal):
        return left == right
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(
            _equal(v, right[k]) for k, v in left.items()
        )
    if isinstance(left, list):
        return len(left) == len(right) and all(
            _equal(a, b) for a, b in zip(left, right)
        )
    return left == right


def _artifact(root, descriptor):
    """Read once and hash the bytes actually consumed, not a prior read."""
    path = gate.contained(root, descriptor["file"])
    with path.open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    _check(
        len(data) <= MAX_BYTES and sha256(data).hexdigest() == descriptor["sha256"],
        "invalid or oversized client artifact",
    )
    if "bytes" in descriptor:
        _check(
            type(descriptor["bytes"]) is int and len(data) == descriptor["bytes"],
            "client artifact size mismatch",
        )
    return path, data


def _media(value):
    return value.partition(";")[0].strip().lower() if isinstance(value, str) else ""


def _map(value):
    return value if isinstance(value, dict) else {}


def _list(value):
    return value if isinstance(value, list) else []


def _text(value):
    return isinstance(value, str) and bool(value)


def _token(event, payload):
    if event in DELTAS:
        return _text(_map(payload).get("delta"))
    for choice in _list(_map(payload).get("choices")):
        delta = _map(_map(choice).get("delta"))
        if any(
            _text(delta.get(k)) for k in ("content", "reasoning_content", "refusal")
        ):
            return True
        if _text(_map(delta.get("function_call")).get("arguments")):
            return True
        if any(
            _text(_map(_map(call).get("function")).get("arguments"))
            for call in _list(delta.get("tool_calls"))
        ):
            return True
    return False


class _SSE:
    """Read actual SSE event boundaries, not HTTP chunks or ready headers."""

    def __init__(self):
        self.line = b""
        self.event = ""
        self.data = []
        self.frames = []
        self.first_ns = None
        self.done = False
        self.size = 0

    def feed(self, chunk, observed_ns):
        self.size += len(chunk)
        _check(self.size <= MAX_BYTES, "response exceeds client bound")
        lines = (self.line + chunk).split(b"\n")
        self.line = lines.pop()
        for raw in lines:
            line = raw.removesuffix(b"\r").decode("utf-8", errors="strict")
            _check("\r" not in line, "unsupported SSE line ending")
            if not line:
                if self.data:
                    _check(not self.done, "SSE data after DONE")
                    text = "\n".join(self.data)
                    if text == "[DONE]":
                        _check(not self.event, "unexpected event type on DONE")
                        self.done = True
                        payload = text
                    else:
                        payload = _json(text)
                        _check(isinstance(payload, dict), "invalid SSE JSON event")
                    self.frames.append((self.event, payload))
                    if self.first_ns is None and _token(self.event, payload):
                        self.first_ns = observed_ns
                else:
                    _check(not self.event, "SSE event without data")
                self.data.clear()
                self.event = ""
            elif not line.startswith(":"):
                field, sep, value = line.partition(":")
                _check(sep and field in ("event", "data"), "unsupported SSE field")
                value = value.removeprefix(" ")
                if field == "event":
                    _check(
                        not self.event and value,
                        "invalid repeated or empty SSE event name",
                    )
                    self.event = value
                else:
                    self.data.append(value)

    def finish(self):
        _check(
            not self.line and not self.data and not self.event and self.frames,
            "incomplete or empty SSE response",
        )
        return self.frames


def _clock_fields(frames, minimum, maximum):
    """Normalize only generated clock metadata; preserve upstream IDs and text.

    The oracle has a pinned wall clock; a live adapter must supply an integer
    current wall timestamp, stable across all of this response's envelopes.
    Wall time here validates metadata only, never latency.
    """
    normalized, seen = [], set()
    for event, payload in frames:
        if event in CLOCK_EVENTS:
            response = _map(payload.get("response"))
            if (
                event == "response.failed"
                and "created_at" not in response
                and _map(response.get("error")).get("code") == "stream_disconnected"
            ):
                # The retained disconnected-error helper generates a *new* ID
                # from Date.now(), not a reference to the prior upstream ID.
                identity = response.get("id")
                _check(
                    isinstance(identity, str)
                    and re.fullmatch(r"resp_[0-9]{13}", identity)
                    and minimum <= int(identity[5:]) // 1000 <= maximum,
                    "invalid generated disconnect response ID",
                )
                response = {**response, "id": "resp_<disconnect-clock>"}
            else:
                created = response.get("created_at")
                _check(
                    type(created) is int and minimum <= created <= maximum,
                    "invalid generated Responses timestamp",
                )
                seen.add(created)
                response = {**response, "created_at": 0}
            payload = {**payload, "response": response}
        normalized.append((event, payload))
    _check(len(seen) == 1, "missing or inconsistent Responses clock")
    return normalized


def _same_frames(left, right):
    return len(left) == len(right) and all(
        a_event == b_event and _equal(a, b)
        for (a_event, a), (b_event, b) in zip(left, right)
    )


@dataclass(frozen=True)
class _Fixture:
    route: str
    request: bytes
    upstream_sha: str
    sizes: tuple
    status: int
    media: str
    semantic: object
    usage_source: str
    output_tokens: int | None
    raw_usage: dict | None


@dataclass(frozen=True)
class Pending:
    id: str
    case: str
    phase: str
    status: int
    e2e_us: int
    ttft_us: int | None


def _us(elapsed_ns):
    _check(elapsed_ns > 0, "unresolvable client monotonic duration")
    return (elapsed_ns + 999) // 1000  # round up to gate's integer-us resolution


class _StrictResponse(http.client.HTTPResponse):
    def _read_and_discard_trailer(self):
        # CPython normally treats EOF in place of the final CRLF as normal.
        # This no-trailers fixture profile needs an observed message terminator.
        _check(
            self.fp.readline(3) == b"\r\n",
            "missing or unsupported HTTP chunk terminator",
        )


class _Loopback(http.client.HTTPConnection):
    response_class = _StrictResponse

    def connect(self):
        # Do not even invoke getaddrinfo(): numeric IPv4 on one known interface.
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.sock.connect(("127.0.0.1", self.port))


def _request(port, token, request_id, case_id, phase, fixture, deadline):
    # No URL parser, DNS hostname, proxies, redirects, jars, or pool reuse.
    timeout = (deadline - monotonic_ns()) / 1_000_000_000
    _check(timeout > 0, "fixture phase deadline exceeded")
    conn = _Loopback("127.0.0.1", port, timeout=timeout)
    conn.auto_open = False  # an HTTP error cannot reconnect/retry
    transport, watchdog = None, None
    try:
        start = monotonic_ns()
        wall_start = time_ns() // 1_000_000_000
        conn.connect()
        transport = conn.sock
        _check(
            transport.getpeername()[:2] == ("127.0.0.1", port),
            "not fixture loopback peer",
        )

        def interrupt():
            # Socket timeouts bound each I/O; a separate absolute cutoff also
            # stops a peer that continually sends partial headers or chunks.
            try:
                transport.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

        remaining = (deadline - monotonic_ns()) / 1_000_000_000
        _check(remaining > 0, "fixture connect exhausted phase deadline")
        watchdog = Timer(remaining, interrupt)
        watchdog.daemon = True
        watchdog.start()
        conn.request(
            "POST",
            ROUTES[fixture.route],
            body=fixture.request,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream, application/json",
                "Accept-Encoding": "identity",
                "Connection": "close",
                "X-Benchmark-Request-Id": request_id,
            },
        )
        with conn.getresponse() as response:
            _check(
                response.status == fixture.status,
                "fixture HTTP outcome differs from oracle",
            )
            content_types = response.headers.get_all("Content-Type", [])
            _check(
                len(content_types) == 1 and _media(content_types[0]) == fixture.media,
                "fixture content type differs from oracle",
            )
            _check(
                response.headers.get_all("Content-Encoding", []) in ([], ["identity"]),
                "unsupported content encoding",
            )
            transfers = response.headers.get_all("Transfer-Encoding", [])
            lengths = response.headers.get_all("Content-Length", [])
            _check(
                (transfers == ["chunked"] and not lengths and response.chunked)
                or (
                    not transfers
                    and len(lengths) == 1
                    and response.length is not None
                    and 0 < response.length <= MAX_BYTES
                ),
                "unsupported response framing",
            )
            sse = _SSE() if fixture.media == "text/event-stream" else None
            refusal = bytearray()
            while True:
                data = response.read1(16 * 1024)
                observed = monotonic_ns()
                _check(observed < deadline, "fixture response exhausted phase deadline")
                if not data:
                    end = observed
                    _check(response.length in (0, None), "incomplete HTTP response")
                    break
                if sse is not None:
                    sse.feed(data, observed)
                else:
                    refusal.extend(data)
                    _check(len(refusal) <= MAX_BYTES, "refusal exceeds client bound")
        wall_end = time_ns() // 1_000_000_000
        if sse is not None:
            actual = sse.finish()
            if fixture.route == "chat-responses":
                actual = _clock_fields(
                    actual,
                    wall_start - CLOCK_TOLERANCE_SECONDS,
                    wall_end + CLOCK_TOLERANCE_SECONDS,
                )
            _check(
                _same_frames(actual, fixture.semantic),
                "fixture SSE differs from golden semantics",
            )
            first = sse.first_ns
        else:
            _check(
                _equal(_json(refusal.decode("utf-8")), fixture.semantic),
                "fixture refusal differs from golden semantics",
            )
            first = None
        _check(
            first is not None or fixture.output_tokens is None,
            "reported usage without observable semantic output",
        )
        return Pending(
            request_id,
            case_id,
            phase,
            fixture.status,
            _us(end - start),
            None if first is None else _us(first - start),
        )
    except (OSError, ValueError, http.client.HTTPException, RecursionError) as exc:
        # Preserve the only safe diagnostic: the known schedule ID and fixed
        # semantic reason. HTTP/JSON exceptions can contain upstream bytes.
        reason = str(exc) if isinstance(exc, ClientError) else type(exc).__name__
        raise ClientError(f"{request_id}: {reason}") from None
    finally:
        if watchdog is not None:
            watchdog.cancel()
            watchdog.join()
        conn.close()


def _fixture(manifest_dir, golden_dir, case, row, clock):
    _check(
        case["route"] in ROUTES and case["expectedStatus"] in (200, 429),
        "unsupported full-request fixture route or outcome",
    )
    request = _artifact(manifest_dir, case["request"])[1]
    body = _json(request.decode("utf-8"))
    _check(
        isinstance(body, dict)
        and body.get("stream") is True
        and _text(body.get("model")),
        "fixture must request streaming",
    )
    _check(
        isinstance(
            body.get("messages" if case["route"] == "autoclaw-direct" else "input"),
            list,
        ),
        "fixture request format does not match route",
    )
    upstream = _artifact(manifest_dir, case["upstream"])[1]
    sizes = _json(_artifact(manifest_dir, case["chunks"])[1].decode("utf-8"))
    _check(
        isinstance(sizes, list)
        and sizes
        and all(type(n) is int and n > 0 for n in sizes)
        and sum(sizes) == len(upstream)
        and len(sizes) == case["upstreamChunks"],
        "fixture chunk sidecar does not cover upstream bytes",
    )
    status = case["expectedStatus"]
    media = "text/event-stream" if status == 200 else "application/json"
    _check(
        type(row["status"]) is int
        and row["status"] == status
        and _media(row["contentType"]) == media
        and "comparison" not in row,
        "golden shape does not match fixture outcome",
    )
    wire = _artifact(golden_dir, row["wire"])[1]
    if status == 200:
        sse = _SSE()
        sse.feed(wire, None)
        semantic = sse.finish()
        if case["route"] == "chat-responses":
            semantic = _clock_fields(semantic, clock // 1000, clock // 1000)
    else:
        semantic = _json(wire.decode("utf-8"))
        _check(
            isinstance(_map(semantic).get("error"), dict),
            "missing golden refusal error",
        )
    raw = row["rawUsage"]
    source, output = case["usageSource"], case["outputTokens"]
    if source == "reported":
        count = _map(raw).get("completion_tokens")
        _check(
            status == 200
            and type(count) is int
            and count > 0
            and count == output
            and "estimated" not in raw,
            "invalid reported golden raw usage",
        )
    elif source == "estimated":
        _check(
            status == 200 and _map(raw).get("estimated") is True and output is None,
            "unlabelled golden estimate",
        )
    else:
        _check(
            source == "none" and raw is None and output is None,
            "unexpected golden raw usage",
        )
    return _Fixture(
        case["route"],
        request,
        case["upstream"]["sha256"],
        tuple(sizes),
        status,
        media,
        semantic,
        source,
        output,
        raw,
    )


def prepare(plan_path, plan, job, cases):
    """Preflight read-only artifacts after driver has verified local run approval."""
    _check(
        job["scope"] == "full-request",
        "HTTP fixture client is not a response-replay driver",
    )
    path = Path(plan_path).resolve(strict=True)
    root = path.parent
    _, raw_plan = _artifact(root, {"file": path.name, "sha256": job["planSha256"]})
    _check(
        _equal(gate.decode_json(raw_plan.decode("utf-8")), plan),
        "client plan/job binding mismatch",
    )
    traffic_desc = plan["profileArtifacts"]["traffic"]
    _check(
        traffic_desc["sha256"] == job["profile"]["trafficSha256"],
        "client traffic not bound to job",
    )
    traffic = _json(_artifact(root, traffic_desc)[1].decode("utf-8"))
    _check(
        _equal(_map(traffic).get("client"), TRAFFIC),
        "unsupported client traffic profile",
    )
    manifest_path, manifest_data = _artifact(root, plan["fixtures"])
    manifest = _json(manifest_data.decode("utf-8"))
    _check(
        type(manifest["schemaVersion"]) is int and manifest["schemaVersion"] == 1,
        "unsupported client fixture manifest",
    )
    _check(
        _equal({row["id"]: row for row in manifest["cases"]}, cases)
        and len(manifest["cases"]) == len(cases),
        "fixture matrix changed",
    )
    parity = _json(_artifact(root, plan["review"]["parity"])[1].decode("utf-8"))
    _check(
        parity["kind"] == "post-p1-semantic-parity"
        and parity["fixturesSha256"] == plan["fixtures"]["sha256"],
        "unbound parity receipt",
    )
    golden_path, golden_data = _artifact(root, parity["goldenReport"])
    golden = _json(golden_data.decode("utf-8"))
    _check(
        type(golden["schemaVersion"]) is int
        and golden["schemaVersion"] == 1
        and golden["fixtureManifestSha256"] == plan["fixtures"]["sha256"]
        and golden["sourceRef"] == ORACLE_REF
        and golden["scope"] == ORACLE_SCOPE
        and type(golden["captureClockMs"]) is int
        and golden["captureClockMs"] == ORACLE_CLOCK,
        "unbound Node fixture golden",
    )
    rows = {row["caseId"]: row for row in golden["cases"]}
    _check(
        len(rows) == len(golden["cases"]) and set(rows) == set(cases),
        "incomplete golden set",
    )
    fixtures = {}
    for case_id in job["counts"]:
        case = cases[case_id]
        _check(
            job["fixtureHashes"][case_id]
            == {k: case[k]["sha256"] for k in ("request", "upstream", "chunks")},
            "job fixture hash mismatch",
        )
        fixtures[case_id] = _fixture(
            manifest_path.parent,
            golden_path.parent,
            case,
            rows[case_id],
            golden["captureClockMs"],
        )
    return FixtureClient(job, fixtures)


def _rows(doc, expected, phase):
    rows = doc["requests"]
    _check(isinstance(rows, list), "invalid witness request list")
    found = {}
    for row in rows:
        request_id = row["id"]
        _check(
            isinstance(request_id, str)
            and request_id in expected
            and request_id not in found
            and row["case"] == expected[request_id]
            and row.get("phase", phase) == phase,
            "missing, duplicate, or wrongly correlated witness request",
        )
        found[request_id] = row
    _check(found.keys() == expected.keys(), "incomplete witness request coverage")
    return found


class FixtureClient:
    def __init__(self, job, fixtures):
        self.job = job
        self.fixtures = fixtures
        counts = job["counts"]
        self.concurrency = job["concurrency"]
        warmup = job["warmupRequests"]
        _check(
            counts
            and set(counts) == fixtures.keys()
            and all(type(count) is int and count > 0 for count in counts.values())
            and sum(counts.values()) <= MAX_REQUESTS
            and type(warmup) is int
            and 1 <= warmup <= MAX_REQUESTS
            and type(self.concurrency) is int
            and 1 <= self.concurrency <= MAX_CONCURRENCY,
            "unsupported fixture client workload bounds",
        )
        ordered = [case for case in sorted(counts) for _ in range(counts[case])]
        rng = random.Random(job["seed"])
        rng.shuffle(ordered)
        # Warm-up cycles the same seeded mix (use a prefix if warm-up is shorter).
        self.orders = {
            "measured": tuple(ordered),
            "warmup": tuple(ordered[i % len(ordered)] for i in range(warmup)),
        }

    def schedule(self, phase):
        """Preserve nominal wave order, not an assertion of socket arrival order."""
        _check(phase in PHASES, "unsupported fixture phase")
        return {
            f"r{self.job['round']:03}-{self.job['case'].replace('_', 'x')}-"
            f"{self.job['variant']}-{phase}-{i:05}": case
            for i, case in enumerate(self.orders[phase])
        }

    def run_phase(self, port, synthetic_token, *, phase, job_timeout_seconds):
        _check(
            type(port) is int
            and 1 <= port <= 65535
            and isinstance(synthetic_token, str)
            and TOKEN.fullmatch(synthetic_token),
            "explicit loopback port and disposable fixture bearer are required",
        )
        _check(
            type(job_timeout_seconds) in (int, float)
            and 0 < job_timeout_seconds <= 3600,
            "invalid fixture phase deadline",
        )
        schedule = list(self.schedule(phase).items())
        deadline = monotonic_ns() + job_timeout_seconds * 1_000_000_000
        out = []
        with ThreadPoolExecutor(max_workers=self.concurrency) as pool:
            for offset in range(0, len(schedule), self.concurrency):
                _check(monotonic_ns() < deadline, "fixture phase deadline exhausted")
                futures = [
                    pool.submit(
                        _request,
                        port,
                        synthetic_token,
                        request_id,
                        case,
                        phase,
                        self.fixtures[case],
                        deadline,
                    )
                    for request_id, case in schedule[offset : offset + self.concurrency]
                ]
                out.extend(future.result() for future in futures)
        return out

    def finish(
        self, run_dir, pending, mock_witness, accounting_witness, upstream_reads
    ):
        """Call only after measured drain; reject incomplete evidence without samples."""
        run_dir = Path(run_dir).resolve(strict=True)
        unique_descriptors = (mock_witness, accounting_witness, upstream_reads)
        inputs = [_artifact(run_dir, artifact) for artifact in unique_descriptors]
        _check(
            len({path for path, _ in inputs}) == len(inputs),
            "witness paths must be distinct",
        )
        mock, accounting, reads = [_json(data.decode("utf-8")) for _, data in inputs]
        for doc in (mock, accounting, reads):
            _check(
                type(doc["schemaVersion"]) is int
                and doc["schemaVersion"] == 1
                and _equal(doc["job"], self.job),
                "witness does not bind to this job",
            )
        _check(
            mock["source"] == "fixture-upstream-writes"
            and accounting["source"] == "database"
            and reads["source"] == "serving-upstream-reads"
            and accounting["phase"] == reads["phase"] == "measured",
            "unproven witness source or phase",
        )
        expected = self.schedule("measured")
        for row in mock["requests"]:
            _check(row.get("phase") in PHASES, "missing mock phase")

        for phase in PHASES:
            by_phase = _rows(
                {"requests": [r for r in mock["requests"] if r["phase"] == phase]},
                self.schedule(phase),
                phase,
            )
            for row in by_phase.values():
                self._segmentation(row, "writeSizes")
        persisted = _rows(accounting, expected, "measured")
        observed_reads = _rows(reads, expected, "measured")
        _check(
            isinstance(pending, list)
            and all(isinstance(row, Pending) for row in pending)
            and Counter(row.id for row in pending) == Counter(expected.keys()),
            "missing or duplicate measured client samples",
        )
        samples = []
        for row in pending:
            _check(
                row.phase == "measured" and row.case == expected[row.id],
                "measured client correlation mismatch",
            )
            fixture = self.fixtures[row.case]
            read, bill = observed_reads[row.id], persisted[row.id]
            _check(
                type(row.status) is int
                and row.status == fixture.status
                and type(row.e2e_us) is int
                and row.e2e_us > 0
                and (
                    (row.ttft_us is None and fixture.output_tokens is None)
                    or (type(row.ttft_us) is int and 0 < row.ttft_us <= row.e2e_us)
                ),
                "invalid measured outcome or timings",
            )
            self._segmentation(read, "readSizes")
            _check(
                bill["route"] == fixture.route
                and _equal(bill["rawUsage"], fixture.raw_usage)
                and (
                    fixture.usage_source != "reported"
                    or type(_map(bill["rawUsage"]).get("completion_tokens")) is int
                ),
                "durably observed unbuffered usage differs from golden",
            )
            tx = bill["transactionId"]
            if fixture.raw_usage is None:
                _check(
                    bill["outcome"] == "no-write" and tx is None,
                    "unexpected durable write",
                )
            else:
                # Batched writes may share a committed transaction. Request
                # correlation is enforced independently by exact unique IDs.
                _check(
                    bill["outcome"] == "committed"
                    and _text(tx.strip() if isinstance(tx, str) else tx),
                    "missing durable transaction ID",
                )
            samples.append(
                {
                    "id": row.id,
                    "case": row.case,
                    "success": True,
                    "semanticMatch": True,
                    "status": row.status,
                    "usageSource": fixture.usage_source,
                    "outputTokens": bill["rawUsage"]["completion_tokens"]
                    if fixture.usage_source == "reported"
                    else None,
                    "upstreamChunks": len(read["readSizes"]),
                    "e2eUs": row.e2e_us,
                    "ttftUs": row.ttft_us,
                }
            )
        # Persist the independent witness bindings along with the gate samples.
        raw = (
            json.dumps(
                {
                    "schemaVersion": 1,
                    "requests": samples,
                    "witnesses": {
                        "mockWrites": mock_witness,
                        "upstreamReads": upstream_reads,
                        "durableAccounting": accounting_witness,
                    },
                },
                allow_nan=False,
                sort_keys=True,
            )
            + "\n"
        ).encode("utf-8")
        filename = "client-samples.json"
        fd = os.open(run_dir / filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
        return {"file": filename, "sha256": sha256(raw).hexdigest(), "bytes": len(raw)}

    def _segmentation(self, row, sizes_key):
        fixture = self.fixtures[row["case"]]
        size_values = row[sizes_key]
        _check(
            row["route"] == fixture.route
            and row["upstreamSha256"] == fixture.upstream_sha
            and isinstance(size_values, list)
            and all(type(n) is int for n in size_values)
            and tuple(size_values) == fixture.sizes,
            "actual upstream route or segmentation mismatch",
        )
