"""Independent result checks and read-only kernel collection for replay jobs."""

import hashlib
import importlib.util
import json
import os
import re
import stat
import sys
import threading
from collections import Counter
from decimal import Decimal
from pathlib import Path

sys.dont_write_bytecode = True
_MEASURE = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "gate72_adapter_kernel", _MEASURE / "adapter" / "evidence.py"
)
_kernel = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_kernel)

if str(_MEASURE) not in sys.path:
    sys.path.insert(0, str(_MEASURE))
from golden_evidence import ORACLE_CLOCK, ORACLE_REF, ORACLE_SCOPE

EvidenceError = _kernel.EvidenceError
need = _kernel._require
sha = _kernel._sha
MODES = {"go-pure-replay": ("pure", "in-process"), "go-uds-replay": ("uds", "af-unix")}
MAX_JSON = 64 << 20
MAX_WIRE = 16 << 20
MAX_SEGMENTS = 65536
MAX_CALLS = 4 * MAX_SEGMENTS
COMPONENT = re.compile(r"[A-Za-z0-9_.-]+\Z")


def decode(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_kernel._unique,
                      parse_float=Decimal, parse_constant=_kernel._nonfinite)


def equal(left, right):
    """Strict JSON equality; exact numbers, never bool/int coercion."""
    if type(left) in (int, Decimal) and type(right) in (int, Decimal):
        return left == right
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(equal(v, right[k]) for k, v in left.items())
    if isinstance(left, (list, tuple)):
        return len(left) == len(right) and all(equal(a, b) for a, b in zip(left, right))
    return left == right


def exact(obj, keys, message):
    need(isinstance(obj, dict) and set(obj) == set(keys), message)


def integer(value, low, high):
    return type(value) is int and low <= value <= high


def read_regular(path, limit=MAX_JSON, *, private=False):
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        before = os.fstat(stream.fileno())
        need(stat.S_ISREG(before.st_mode) and 0 < before.st_size <= limit,
             "missing or oversized regular evidence file")
        if private:
            need(before.st_uid == os.geteuid() and not before.st_mode & 0o077,
                 "unexpected control file owner or mode")
        data = stream.read(before.st_size + 1)
        after = path.lstat()
        need(stat.S_ISREG(after.st_mode) and len(data) == before.st_size
             and (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns)
             == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns),
             "artifact changed while reading")
        return data


def artifact(root, desc, limit=MAX_JSON):
    need(isinstance(desc, dict) and {"file", "sha256"} <= desc.keys()
         and set(desc) <= {"file", "sha256", "bytes"}, "invalid artifact descriptor")
    path = root
    for part in desc["file"].split("/"):
        need(COMPONENT.fullmatch(part) and part not in (".", ".."), "unsafe artifact path")
        path = path / part
    need(path.resolve(strict=True) == path and root in path.parents, "artifact escapes root")
    data = read_regular(path, limit)
    need(sha(data) == _kernel._hex(desc["sha256"]) and ("bytes" not in desc
         or type(desc["bytes"]) is int and desc["bytes"] == len(data)), "artifact pin mismatch")
    return path, data


def check_leaf(value, *, empty):
    cgroup = Path(value)
    root = _kernel._CGROUP
    need(cgroup.is_absolute() and root in cgroup.parents and cgroup.is_dir()
         and cgroup.resolve(strict=True) == cgroup and all(COMPONENT.fullmatch(p)
         for p in cgroup.relative_to(root).parts), "expected canonical cgroup v2 leaf")
    need(_kernel._counters((cgroup / "cgroup.stat").read_bytes()).get("nr_descendants") == 0,
         "measurement cgroup is not a leaf")
    if empty:
        need(not (cgroup / "cgroup.procs").read_bytes().strip(), "measurement leaf is occupied")
    return cgroup


def frames(wire):
    """Compare ordered SSE messages at real event boundaries, not wire formatting."""
    event, data, ordered = "", [], []
    lines = wire.decode("utf-8").split("\n")
    need(lines.pop() == "", "SSE ends mid-line")
    for raw in lines:
        line = raw.removesuffix("\r")
        need("\r" not in line, "invalid SSE line ending")
        if not line:
            if data:
                payload = "\n".join(data)
                if payload == "[DONE]":
                    need(not event, "unexpected event type on DONE")
                else:
                    payload = decode(payload.encode("utf-8"))
                    need(isinstance(payload, dict), "SSE data is not a JSON object")
                ordered.append((event, payload))
            else:
                need(not event, "SSE event missing data")
            event, data = "", []
        elif not line.startswith(":"):
            field, sep, value = line.partition(":")
            value = value.removeprefix(" ")
            need(sep and field in ("event", "data"), "unexpected SSE field")
            if field == "event":
                need(not event and value, "repeated or empty SSE event")
                event = value
            else:
                data.append(value)
    need(not data and not event and ordered and sum(p == "[DONE]" for _, p in ordered) <= 1,
         "incomplete response or duplicate DONE")
    return ordered


def fixture_source(plan_path, plan, job):
    root = plan_path.parent
    path, raw = artifact(root, plan["fixtures"])
    manifest = decode(raw)
    need(type(manifest["schemaVersion"]) is int and manifest["schemaVersion"] == 1,
         "invalid replay fixture manifest")
    case_id = job["case"]
    matches = [row for row in manifest["cases"] if row["id"] == case_id]
    need(len(matches) == 1 and set(job["counts"]) == {case_id}, "invalid replay lane")
    case = matches[0]
    need(case["route"] in ("autoclaw-direct", "chat-responses")
         and case["origin"] in ("synthetic", "authorized-redacted")
         and "comparison" not in case and integer(case["expectedStatus"], 200, 200)
         and case["usageSource"] == "reported" and integer(case["outputTokens"], 1, 2**53 - 1),
         "fixture is not eligible reported replay")
    pieces = {}
    for key, limit in (("request", 4 << 20), ("upstream", MAX_WIRE - 1), ("chunks", 4 << 20)):
        _, pieces[key] = artifact(path.parent, case[key], limit)
        need(job["fixtureHashes"][case_id][key] == sha(pieces[key]), "wrong job fixture pin")
    sizes = decode(pieces["chunks"])
    total = len(pieces["upstream"])
    need(type(sizes) is list and integer(case["upstreamChunks"], 1, MAX_SEGMENTS)
         and len(sizes) == case["upstreamChunks"] and all(integer(n, 1, total) for n in sizes)
         and sum(sizes) == total, "invalid pinned replay segmentation")
    _, parity = artifact(root, plan["review"]["parity"])
    golden_path, raw = artifact(root, decode(parity)["goldenReport"])
    golden = decode(raw)
    need(integer(golden["schemaVersion"], 1, 1) and golden["sourceRef"] == ORACLE_REF
         and golden["scope"] == ORACLE_SCOPE and integer(golden["captureClockMs"], ORACLE_CLOCK, ORACLE_CLOCK)
         and golden["fixtureManifestSha256"] == plan["fixtures"]["sha256"], "wrong oracle binding")
    matches = [row for row in golden["cases"] if row["caseId"] == case_id]
    need(len(matches) == 1, "missing or duplicate golden case")
    row = matches[0]
    need(integer(row["status"], 200, 200) and "comparison" not in row
         and row["contentType"].partition(";")[0].strip().lower() == "text/event-stream"
         and type(row["truncations"]) is list and len(row["truncations"]) == 1
         and type(row["truncations"][0]) is bool
         and integer(row["rawUsage"]["completion_tokens"], case["outputTokens"], case["outputTokens"]),
         "invalid golden replay outcome")
    _, wire = artifact(golden_path.parent, row["wire"], MAX_WIRE)
    return case, sizes, total, row, frames(wire)


def verify_sizes(calls, sizes, total):
    need(isinstance(calls, list) and len(sizes) <= len(calls) <= MAX_CALLS,
         "missing or oversized transfer call list")
    index, remaining = 0, sizes[0]
    for n in calls:
        need(integer(n, 1, remaining), "transfer crosses segment boundary")
        remaining -= n
        if not remaining:
            index += 1
            remaining = sizes[index] if index < len(sizes) else 0
    need(index == len(sizes) and sum(calls) == total, "incomplete transfer segmentation")


def envelope(read_input, descriptor, job, source):
    row = decode(read_input(descriptor))
    need(integer(row["schemaVersion"], 1, 1) and equal(row["job"], job)
         and row["source"] == source, "unbound runtime evidence")
    return row


def verify_replay_results(read_input, result_desc, ipc_desc, *, job, request_ids, fixture, worker_pid, client_pid):
    mode, transport = MODES[job["variant"]]
    case, sizes, total, golden, expected_frames = fixture
    results = decode(read_input(result_desc))
    exact(results, ("schemaVersion", "job", "mode", "transport", "workerPid", "clientPid", "wireBlobs", "requests"),
          "unexpected replay result fields")
    need(integer(results["schemaVersion"], 1, 1) and equal(results["job"], job)
         and results["mode"] == mode and results["transport"] == transport
         and integer(results["workerPid"], worker_pid, worker_pid)
         and integer(results["clientPid"], client_pid, client_pid) and worker_pid != client_pid,
         "wrong replay job, transport or peers")
    wires = results["wireBlobs"]
    need(isinstance(wires, dict) and 1 <= len(wires) <= 4, "invalid wire retention roster")
    wire_bytes, sizes_by_hash = 0, {}
    for digest, desc in wires.items():
        need(_kernel._hex(digest) == desc["sha256"] and desc["file"] == f"wire-{digest[:16]}.sse"
             and integer(desc["bytes"], 1, MAX_WIRE - wire_bytes), "invalid wire descriptor or budget")
        wire = read_input(desc)
        wire_bytes += len(wire)
        need(equal(frames(wire), expected_frames), "ordered SSE differs from golden")
        sizes_by_hash[digest] = len(wire)
    rows = results["requests"]
    need(isinstance(rows, list) and len(rows) == len(request_ids), "wrong replay result count")
    found, used, samples = {}, set(), []
    for row in rows:
        rid, digest, length = row["id"], row["actualSseSha256"], row["actualSseBytes"]
        need(rid in request_ids and rid not in found and digest in sizes_by_hash
             and integer(length, sizes_by_hash[digest], sizes_by_hash[digest]), "unbound replay request or wire")
        used.add(digest)
        transfer = row["pipelineReads"]
        need(integer(transfer["bytes"], total, total) and transfer["sha256"] == case["upstream"]["sha256"]
             and integer(transfer["completeSegments"], len(sizes), len(sizes))
             and type(transfer["eof"]) is bool, "pipeline read witness differs from fixture")
        verify_sizes(transfer["callSizes"], sizes, total)
        stats = row["stats"]
        need(stats.get("queue") is None and stats["usageSource"] == "reported"
             and stats["terminal"] in ("eof", "done", "truncated")
             and stats["truncated"] is golden["truncations"][0]
             and (stats["terminal"] != "truncated" or stats["truncated"])
             and (case["route"] != "autoclaw-direct" or (stats["terminal"] == "truncated") == stats["truncated"])
             and equal(stats["rawUsage"], golden["rawUsage"]), "terminal, truncation or usage differs from golden")
        elapsed, ttft = row["e2eUs"], row["ttftUs"]
        need(integer(elapsed, 1, 2**53 - 1) and integer(ttft, 1, elapsed), "invalid latency or TTFT")
        found[rid] = row
        samples.append({"id": rid, "case": case["id"], "success": True, "semanticMatch": True,
                        "status": 200, "usageSource": stats["usageSource"], "outputTokens": case["outputTokens"],
                        "upstreamChunks": len(sizes), "e2eUs": elapsed, "ttftUs": ttft})
    need(found.keys() == request_ids.keys() and used == wires.keys(), "incomplete or unused replay evidence")
    if mode == "pure":
        need(ipc_desc is None, "unexpected pure replay IPC evidence")
    else:
        trace = envelope(read_input, ipc_desc, job, "replay-af-unix")
        need(trace["phase"] == "measured" and isinstance(trace["requests"], list)
             and len(trace["requests"]) == len(found), "wrong measured IPC roster")
        seen = set()
        for row in trace["requests"]:
            rid = row["id"]
            need(rid in found and rid not in seen and row["case"] == request_ids[rid]
                 and row["route"] == case["route"] and integer(row["goPid"], worker_pid, worker_pid)
                 and integer(row["clientPid"], client_pid, client_pid), "IPC peers, route or ID mismatch")
            seen.add(rid)
            result = found[rid]
            pipeline = result["pipelineReads"]
            need(integer(row["ingressBytes"], total, total)
                 and row["ingressSha256"] == case["upstream"]["sha256"]
                 and integer(row["ingressSegments"], len(sizes), len(sizes))
                 and equal(row["ingressCallSizes"], sizes)
                 and equal(row["pipelineReadBytes"], pipeline["bytes"])
                 and row["pipelineReadSha256"] == pipeline["sha256"]
                 and equal(row["pipelineReadSegments"], pipeline["completeSegments"])
                 and equal(row["pipelineReadCallSizes"], pipeline["callSizes"])
                 and integer(row["egressBytes"], result["actualSseBytes"], result["actualSseBytes"])
                 and row["egressSha256"] == result["actualSseSha256"], "IPC transfer differs from observed replay")
            serving = row["servingWriteSizes"]
            need(isinstance(serving, list) and 1 <= len(serving) <= MAX_CALLS
                 and all(integer(n, 1, row["egressBytes"]) for n in serving)
                 and sum(serving) == row["egressBytes"], "invalid serving write boundaries")
            verify_sizes(row["egressCallSizes"], serving, row["egressBytes"])
    return {"schemaVersion": 1, "requests": samples}


class ReplayCollector(_kernel.Collector):
    """Reuse the reviewed kernel sampling methods with an exact one-Go-PID roster."""

    def __init__(self, run_dir, job, cgroup, worker_pid, worker_sha, supervisor_pid):
        need(sys.platform == "linux" and job["scope"] == "response-replay"
             and job["variant"] in MODES, "collector requires a Linux replay job")
        self.run_dir = Path(run_dir).resolve(strict=True)
        self.job = _kernel._json(_kernel._encoding(job))
        self.cpus = _kernel._cpus(job["profile"]["cpuset"])
        self.cgroup = check_leaf(cgroup, empty=False)
        relative = self.cgroup.relative_to(_kernel._CGROUP)
        self.group = "/" + relative.as_posix()
        self.ancestors = list(reversed(self.cgroup.parents[:len(relative.parts)])) + [self.cgroup]
        self.workers = {_kernel._pid(worker_pid): ("go", _kernel._hex(worker_sha))}
        self.excluded = {_kernel._pid(supervisor_pid), os.getpid()}
        need(len(self.excluded) == 2 and worker_pid not in self.excluded, "worker overlaps excluded processes")
        self.kernel = self.run_dir / "kernel"
        self.kernel.mkdir(mode=0o700)
        self._stop, self._thread, self._failure = threading.Event(), None, None
        self._before = self._after = self._identity = None
        self._claimed, self._rss_samples, self._finished = set(), [], False
        self.worker_pid, self.client_pid = worker_pid, supervisor_pid

    def finish(self, payload, *, request_ids, fixture, window, worker_window):
        need(self._after is not None and not self._finished, "no complete unpublished replay window")
        self._finished = True
        need(dict(Counter(request_ids.values())) == self.job["counts"], "wrong scheduled replay IDs")
        exact(payload, ("observedProfile", "isolation", "metrics", "replayResults", "ipcTrace"),
              "wrong replay collect payload")
        profile = payload["observedProfile"]
        exact(profile, _kernel._PROFILE, "incomplete observed replay profile")
        for key, desc in profile.items():
            need(sha(self._input(desc)) == self.job["profile"][key + "Sha256"], "observed profile differs from plan")
        isolation = payload["isolation"]
        lifecycle = envelope(self._input, isolation, self.job, "approved-runtime-attestation")
        need(all(lifecycle[key] is True for key in _kernel._ISOLATION)
             and _kernel._label(lifecycle["reviewer"])
             and equal(lifecycle["measuredRequests"], request_ids)
             and integer(lifecycle["warmupCompleted"], self.job["warmupRequests"], self.job["warmupRequests"])
             and all(type(lifecycle[k]) is int and lifecycle[k] == v for k, v in window.items()),
             "unbound replay runtime attestation")
        metrics_desc = payload["metrics"]
        metrics = envelope(self._input, metrics_desc, self.job, "worker-instrumentation")
        start, end = _kernel._ns(metrics["startNs"]), _kernel._ns(metrics["endNs"])
        need((start, end) == worker_window and self.start_ns == window["startNs"]
             and self.end_ns == window["endNs"] and 0 < window["warmupDrainedNs"] <= self.start_ns
             <= start <= window["measuredStartNs"] < window["measuredDrainedNs"] <= end <= self.end_ns,
             "worker instrumentation outside measured window")
        need(type(metrics["workers"]) is list and len(metrics["workers"]) == 1,
             "expected one instrumented Go worker")
        worker = metrics["workers"][0]
        need(integer(worker["pid"], self.worker_pid, self.worker_pid), "wrong instrumented PID")
        alloc, phase = worker["allocations"], worker["phaseCpuUs"]
        need(alloc["method"] == "Go runtime.ReadMemStats TotalAlloc cumulative heap bytes"
             and phase["method"] == "Unpartitioned cgroup CPU retained in other",
             "unexpected instrumentation methods")
        allocated = _kernel._int(alloc["after"]) - _kernel._int(alloc["before"])
        zero = dict.fromkeys(_kernel._PHASES, 0)
        need(allocated >= 0 and equal(phase["before"], zero) and equal(phase["after"], zero),
             "regressed allocation counter or unsupported CPU attribution")
        samples = [r for r in self._rss_samples if self.start_ns <= r["startNs"] <= r["endNs"] <= self.end_ns]
        need(samples, "no complete in-window RSS sample")
        rss = self._save_json("rss.json", {"schemaVersion": 1, "job": self.job, "samples": samples})
        ipc = payload["ipcTrace"]
        client = verify_replay_results(self._input, payload["replayResults"], ipc, job=self.job,
                                       request_ids=request_ids, fixture=fixture,
                                       worker_pid=self.worker_pid, client_pid=self.client_pid)
        effects = self._save_json("runtime.json", {"schemaVersion": 1, "job": self.job,
                                  "transport": MODES[self.job["variant"]][1], "requestPolicy": None,
                                  "durableAccounting": None, "ipcTrace": ipc})
        proof = self._save_json("isolation.json", {
            "schemaVersion": 1, "kind": "cgroup-v2-local-run", "job": self.job,
            "reviewer": lifecycle["reviewer"], **{k: lifecycle[k] for k in _kernel._ISOLATION},
            "allWorkersCounted": True, "clientAndMockExcluded": True,
            "unchangedEffectiveCgroup": True, "buildIdentityVerified": True, "scopeVerified": True,
            "approvedRuntimeAttestation": isolation, "instrumentation": metrics_desc, "rssSamples": rss,
            "window": {"startNs": self.start_ns, "endNs": self.end_ns}, **self._before["leaf"],
            "cpuStatBefore": self._before["cpu"], "cpuStatAfter": self._after["cpu"],
            "hierarchyBefore": self._before["hierarchy"], "hierarchyAfter": self._after["hierarchy"],
            "workersBefore": self._before["workers"], "workersAfter": self._after["workers"],
            "placementBefore": self._before["placement"], "placementAfter": self._after["placement"],
            "observedProfile": profile, "runtimeEffects": effects,
        })
        return {"peakRssBytes": _kernel._int(max(r["rssBytes"][self.worker_pid] for r in samples), 1),
                "allocatedBytes": allocated, "phaseCpuUs": {**zero, "other": self.total_cpu},
                "metricMethods": {"rss": "peak sampled /proc/PID/smaps_rollup Rss; 25 ms poll, may miss peaks",
                                  "allocations": alloc["method"], "phaseAttribution": phase["method"]},
                "isolationProof": proof}, client
