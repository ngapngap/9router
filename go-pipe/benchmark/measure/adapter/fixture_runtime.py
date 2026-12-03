"""Opt-in synthetic mock diagnostics. No production client or gate integration."""

import json
import re
import socket
import threading
import time
from collections import Counter
from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PHASES = ("warmup", "measured")
ROUTES = {"autoclaw-direct", "chat-responses"}
CASE_ID = re.compile(r"[a-z][a-z0-9-]{0,79}")
REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}")
SHA = re.compile(r"[0-9a-f]{64}")
MAX_FILE = 16 * 1024 * 1024
MAX_REPLAY_BYTES = 64 * 1024 * 1024
MAX_SEGMENTS = 32_768
MAX_TOTAL_WRITES = 1_000_000
MAX_REQUESTS = 10_000
MAX_CONNECTIONS = 128
SOCKET_TIMEOUT = 10.0


class FixtureError(ValueError):
    pass


def _require(condition, message):
    if not condition:
        raise FixtureError(message)


def _unique(pairs):
    mapping = {}
    for key, value in pairs:
        _require(key not in mapping, "duplicate JSON field")
        mapping[key] = value
    return mapping


def _invalid_constant(_value):
    raise FixtureError("nonfinite JSON number")


def _json(data):
    return json.loads(
        data.decode("utf-8"),
        object_pairs_hook=_unique,
        parse_constant=_invalid_constant,
    )


def _read(root, descriptor, *, count_required=True):
    _require(isinstance(descriptor, dict), "invalid artifact descriptor")
    name = descriptor.get("file")
    digest = descriptor.get("sha256")
    count = descriptor.get("bytes")
    _require(
        isinstance(name, str) and bool(name) and not name.startswith(("/", "\\")),
        "artifact path must be local and relative",
    )
    relative = Path(name)
    _require(
        not relative.anchor and ".." not in relative.parts,
        "artifact path escapes its private root",
    )
    _require(
        isinstance(digest, str) and SHA.fullmatch(digest), "missing artifact digest"
    )
    _require(
        (not count_required and "bytes" not in descriptor)
        or (type(count) is int and 0 < count <= MAX_FILE),
        "invalid artifact size",
    )
    path = (root / relative).resolve(strict=True)
    _require(
        root in path.parents and path.is_file(), "artifact is not a contained file"
    )
    with path.open("rb") as stream:
        data = stream.read(MAX_FILE + 1)
    _require(
        0 < len(data) <= MAX_FILE
        and (count is None or len(data) == count)
        and sha256(data).hexdigest() == digest,
        "fixture artifact mismatch",
    )
    return path, data


@dataclass(frozen=True)
class _Replay:
    route: str
    body: bytes
    sizes: tuple[int, ...]


def prepare(plan_path, plan, job, cases, schedules):
    """Prepare one diagnostic runtime from pinned #70 synthetic fixture bytes.

    The caller owns the approved private root and network isolation. This API
    deliberately does not start or configure a worker, account, DB, or proxy.
    """
    _require(
        isinstance(plan, dict)
        and type(plan.get("schemaVersion")) is int
        and plan["schemaVersion"] == 1
        and plan.get("environment") == "isolated-local-replay",
        "expected an isolated local plan",
    )
    _require(
        isinstance(job, dict)
        and type(job.get("schemaVersion")) is int
        and job["schemaVersion"] == 1
        and job.get("scope") == "full-request",
        "expected a full-request job; mock is not needed for response-replay",
    )
    _require(
        isinstance(schedules, Mapping) and set(schedules) == set(PHASES),
        "expected warmup and measured schedules",
    )
    schedule_copy = {}
    seen = set()
    for phase in PHASES:
        rows = schedules[phase]
        _require(
            isinstance(rows, Mapping) and 0 < len(rows) <= MAX_REQUESTS,
            "invalid fixture schedule size",
        )
        for request_id, case_id in rows.items():
            _require(
                isinstance(request_id, str)
                and REQUEST_ID.fullmatch(request_id)
                and request_id not in seen,
                "invalid or repeated request ID",
            )
            _require(
                isinstance(case_id, str) and CASE_ID.fullmatch(case_id),
                "invalid fixture case ID",
            )
            seen.add(request_id)
        schedule_copy[phase] = dict(rows)
    counts = job.get("counts")
    _require(
        isinstance(counts, dict)
        and all(type(n) is int and n > 0 for n in counts.values())
        and Counter(schedule_copy["measured"].values()) == counts,
        "measured schedule does not match job counts",
    )
    warmup = job.get("warmupRequests")
    _require(
        type(warmup) is int
        and len(schedule_copy["warmup"]) == warmup
        and set(schedule_copy["warmup"].values()) <= counts.keys(),
        "warmup schedule does not match job",
    )

    plan_file = Path(plan_path)
    _require(
        plan_file.is_absolute() and not str(plan_file).startswith(("\\\\", "//")),
        "plan must be on a private local path",
    )
    real_plan = plan_file.resolve(strict=True)
    _require(
        not str(real_plan).startswith(("\\\\", "//")) and real_plan.is_file(),
        "plan must resolve to a private local file",
    )
    root = real_plan.parent
    with real_plan.open("rb") as stream:
        plan_bytes = stream.read(MAX_FILE + 1)
    _require(
        0 < len(plan_bytes) <= MAX_FILE
        and sha256(plan_bytes).hexdigest() == job.get("planSha256")
        and _json(plan_bytes) == plan,
        "fixture plan differs from pinned job",
    )
    manifest_path, manifest_bytes = _read(root, plan["fixtures"], count_required=False)
    manifest = _json(manifest_bytes)
    _require(
        isinstance(manifest, dict)
        and type(manifest.get("schemaVersion")) is int
        and manifest["schemaVersion"] == 1
        and isinstance(manifest.get("cases"), list),
        "invalid #70 manifest",
    )
    by_id = {}
    for row in manifest["cases"]:
        _require(
            isinstance(row, dict)
            and isinstance(row.get("id"), str)
            and CASE_ID.fullmatch(row["id"])
            and row["id"] not in by_id,
            "invalid or duplicate manifest case",
        )
        by_id[row["id"]] = row

    hashes = job.get("fixtureHashes")
    _require(
        isinstance(hashes, dict) and hashes.keys() == counts.keys(),
        "fixture pins do not match schedule",
    )
    replay = {}
    total = 0
    for case_id in counts:
        case = by_id.get(case_id)
        _require(
            case is not None
            and cases.get(case_id) == case
            and case.get("origin") == "synthetic"
            and case.get("route") in ROUTES,
            "diagnostic mock accepts only pinned synthetic fixture cases",
        )
        _require(
            isinstance(hashes[case_id], dict)
            and set(hashes[case_id]) == {"request", "upstream", "chunks"}
            and all(
                isinstance(case.get(part), dict)
                and case[part].get("sha256") == expected
                for part, expected in hashes[case_id].items()
            ),
            "fixture pins differ from job",
        )
        # The trigger is not a provider request. Never load or accept prompt data.
        _, body = _read(manifest_path.parent, case["upstream"])
        _, sidecar = _read(manifest_path.parent, case["chunks"])
        sizes = _json(sidecar)
        _require(
            isinstance(sizes, list)
            and 0 < len(sizes) <= MAX_SEGMENTS
            and type(case.get("upstreamChunks")) is int
            and len(sizes) == case["upstreamChunks"]
            and all(type(n) is int and 0 < n <= len(body) for n in sizes)
            and sum(sizes) == len(body),
            "invalid upstream segmentation",
        )
        total += len(body)
        _require(
            total <= MAX_REPLAY_BYTES, "synthetic fixture exceeds replay memory bound"
        )
        replay[case_id] = _Replay(case["route"], body, tuple(sizes))
    _require(
        sum(
            len(replay[case_id].sizes)
            for rows in schedule_copy.values()
            for case_id in rows.values()
        )
        <= MAX_TOTAL_WRITES,
        "synthetic fixture exceeds ledger write bound",
    )
    return FixtureRuntime(job, schedule_copy, replay)


class _Server(ThreadingHTTPServer):
    # Wait for admitted request threads on close; every socket has a timeout.
    daemon_threads = False
    request_queue_size = MAX_CONNECTIONS

    def __init__(self, runtime):
        self.runtime = runtime
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        self.connections = set()
        self.connections_lock = threading.Lock()
        super().__init__(("127.0.0.1", 0), _Handler)

    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(SOCKET_TIMEOUT)
        with self.connections_lock:
            self.connections.add(sock)
        return sock, address

    def close_connections(self):
        # Abort any incomplete header or response rather than trusting a peer's
        # per-operation timeout to bound total connection lifetime at cleanup.
        with self.connections_lock:
            for connection in self.connections:
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def shutdown_request(self, request):
        with self.connections_lock:
            self.connections.discard(request)
        super().shutdown_request(request)

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def handle_error(self, _request, _address):
        # No request identifiers, headers, fixture bytes or stack traces in logs.
        pass


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format, *_args):
        pass

    def handle_expect_100(self):
        self.send_error(400)
        return False

    def do_POST(self):
        self.close_connection = True
        if self.path != "/fixture/v1/replay" or self.request_version != "HTTP/1.1":
            self.send_error(404)
            return
        ids = self.headers.get_all("X-Benchmark-Request-Id", [])
        allowed = {
            "host",
            "content-length",
            "x-benchmark-request-id",
            "connection",
            "accept",
            "accept-encoding",
            "user-agent",
        }
        if (
            self.headers.get_all("Host") != [f"127.0.0.1:{self.server.server_port}"]
            or self.headers.get_all("Content-Length") != ["0"]
            or len(ids) != 1
            or not REQUEST_ID.fullmatch(ids[0])
            or any(name.lower() not in allowed for name in self.headers)
        ):
            self.send_error(400)
            return
        request_id = ids[0]
        claim = self.server.runtime._claim(request_id)
        if claim is None:
            self.send_error(409)
            return
        phase, case_id, replay = claim
        digest = sha256()
        sizes = []
        complete = False
        try:
            # The queue is an upstream SSE event, not an upstream HTTP 429.
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            offset = 0
            for size in replay.sizes:
                payload = replay.body[offset : offset + size]
                self.wfile.write(f"{size:x}\r\n".encode("ascii") + payload + b"\r\n")
                digest.update(payload)
                sizes.append(len(payload))
                offset += size
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            complete = True
        finally:
            self.server.runtime._complete(
                request_id,
                phase,
                case_id,
                replay.route,
                digest.hexdigest(),
                sizes,
                complete,
            )


class FixtureRuntime:
    """Single-use diagnostic fixture; use prepare() and close() in finally."""

    def __init__(self, job, schedules, replay):
        self._job = deepcopy(job)
        self._schedules = schedules
        self._replay = replay
        self._known = set().union(*schedules.values())
        self._changed = threading.Condition()
        self._next = 0
        self._phase = None
        self._active = set()
        self._seen = set()
        self._completed = {}
        self._failed = False
        self._server = self._thread = None
        self._closed = False

    def start(self):
        _require(not self._closed and self._server is None, "fixture is single-use")
        server = _Server(self)
        thread = threading.Thread(target=server.serve_forever, name="benchmark-fixture")
        try:
            thread.start()
        except BaseException:
            server.server_close()
            raise
        self._server, self._thread = server, thread
        return server.server_port

    def open_phase(self, phase):
        with self._changed:
            _require(
                self._server is not None
                and not self._closed
                and not self._failed
                and self._phase is None
                and self._next < len(PHASES)
                and phase == PHASES[self._next],
                "invalid fixture phase transition",
            )
            self._phase = phase

    def _claim(self, request_id):
        with self._changed:
            if request_id not in self._known:
                return None
            phase = self._phase
            case_id = self._schedules.get(phase, {}).get(request_id)
            if (
                self._closed
                or self._failed
                or case_id is None
                or request_id in self._seen
            ):
                self._failed = True
                self._changed.notify_all()
                return None
            self._active.add(request_id)
            self._seen.add(request_id)
            return phase, case_id, self._replay[case_id]

    def _complete(self, request_id, phase, case_id, route, digest, sizes, complete):
        with self._changed:
            self._active.remove(request_id)
            if complete:
                self._completed[request_id] = {
                    "id": request_id,
                    "case": case_id,
                    "phase": phase,
                    "route": route,
                    "upstreamSha256": digest,
                    "writeSizes": sizes,
                }
            else:
                self._failed = True
            self._changed.notify_all()

    def drain(self, phase):
        """Validate mock completion after client drain; not a worker/DB drain."""
        deadline = time.monotonic() + SOCKET_TIMEOUT
        with self._changed:
            _require(
                phase in PHASES and phase == self._phase and not self._closed,
                "cannot drain a closed or inactive fixture phase",
            )
            while self._active and not self._failed:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._changed.wait(remaining)
            if (
                self._failed
                or self._active
                or not self._schedules[phase].keys() <= self._completed.keys()
            ):
                self._failed = True
                raise FixtureError(
                    "fixture requests missing, duplicated, out of phase, or not fully written"
                )
            self._phase = None
            self._next += 1

    def finish(self, run_dir):
        """Seal writes-only diagnostics after both phases. No claim of peer reads."""
        with self._changed:
            _require(
                not self._failed and self._next == len(PHASES), "incomplete fixture run"
            )
        # Stop handling requests before taking the final ledger snapshot.
        self.close()
        with self._changed:
            _require(
                not self._failed and self._completed.keys() == self._known,
                "fixture ledger changed before sealing",
            )
            records = [
                self._completed[request_id]
                for phase in PHASES
                for request_id in self._schedules[phase]
            ]
        payload = (
            json.dumps(
                {
                    "schemaVersion": 1,
                    "job": self._job,
                    "source": "synthetic-loopback-writes",
                    "requests": records,
                },
                sort_keys=True,
                allow_nan=False,
                separators=(",", ":"),
            )
            + "\n"
        ).encode("utf-8")
        name = "synthetic-fixture-writes.json"
        with (Path(run_dir) / name).open("xb") as out:
            out.write(payload)
        return {
            "file": name,
            "bytes": len(payload),
            "sha256": sha256(payload).hexdigest(),
        }

    def close(self):
        with self._changed:
            if self._closed:
                return
            self._closed = True
        if self._server is not None:
            self._server.shutdown()
            self._server.close_connections()
            self._server.server_close()
            self._thread.join()
