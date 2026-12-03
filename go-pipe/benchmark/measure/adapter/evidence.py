"""Read-only Linux/cgroup-v2 evidence collector for approved full-request jobs.

The driver owns process lifecycle and known approved executable digests; the
collector never places workers or changes host settings. The runtime must supply
reviewable job-bound evidence from the serving policy, isolated DB, IPC, worker
instrumentation and sandbox/lifecycle owners. A valid JSON shape is not proof of
producer authenticity; only pinned, independently reviewed producers are eligible.
"""

import hashlib
import json
import os
import re
import stat
import sys
import threading
import time
from collections import Counter
from fractions import Fraction
from pathlib import Path, PurePosixPath


class EvidenceError(ValueError):
    """Unsupported, missing or inconsistent runtime evidence."""


_CGROUP = Path("/sys/fs/cgroup")
_PROC = Path("/proc")
_ROLES = {"slim": {"node"}, "gdoa-coalesced": {"node"}, "go-uds": {"node", "go"}}
_PROFILE = {"traffic", "logging", "db", "policy", "host"}
_WITNESS = {
    "requestPolicy": "serving-policy",
    "durableAccounting": "database",
    "ipcTrace": "worker-af-unix",
}
_MAX_OBSERVATION_BYTES = 64 * 1024 * 1024
_PHASES = ("request", "response", "ipc", "other")
_CONTROLS = {
    "cpuMax": "cpu.max",
    "cpuset": "cpuset.cpus.effective",
    "memoryMax": "memory.max",
}
_ISOLATION = (
    "disposable",
    "noExternalNetwork",
    "noProductionCredentials",
    "warmupExcluded",
    "drainedAccountingIncluded",
    "fixtureHashesVerified",
)
_HASH = re.compile(r"[a-f0-9]{64}\Z")


def _require(ok, message):
    if not ok:
        raise EvidenceError(message)


def _int(value, minimum=0):
    _require(
        type(value) is int and minimum <= value <= 2**53 - 1,
        "invalid or out-of-range evidence integer",
    )
    return value


def _pid(value):
    return _int(value, 1)


def _ns(value):
    _require(type(value) is int and 0 < value < 2**63, "invalid monotonic timestamp")
    return value


def _label(value):
    _require(
        isinstance(value, str) and bool(value.strip()) and len(value) <= 256,
        "missing or invalid evidence label",
    )
    return value


def _hex(value):
    _require(
        isinstance(value, str) and _HASH.fullmatch(value), "invalid evidence SHA-256"
    )
    return value


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _sha_stream(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(128 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _unique(items):
    obj = {}
    for key, value in items:
        _require(key not in obj, "duplicate evidence JSON key")
        obj[key] = value
    return obj


def _nonfinite(_value):
    raise EvidenceError("non-finite evidence JSON number")


def _json(raw):
    return json.loads(
        raw.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_nonfinite
    )


def _encoding(obj):
    return (
        json.dumps(obj, sort_keys=True, allow_nan=False, separators=(",", ":")) + "\n"
    ).encode()


def _counters(raw):
    values = {}
    for line in raw.decode("ascii").splitlines():
        parts = line.split()
        _require(len(parts) == 2, "malformed kernel counter")
        key, value = parts
        _require(key not in values and value.isdecimal(), "malformed kernel counter")
        values[key] = int(value)
    return values


def _cpu_delta(before, after):
    keys = ("user_usec", "system_usec", "usage_usec")
    _require(
        set(keys) <= before.keys() and set(keys) <= after.keys(),
        "missing cgroup CPU counters",
    )
    user, system, usage = (after[key] - before[key] for key in keys)
    _require(
        user >= 0 and system >= 0 and usage > 0 and abs(usage - user - system) <= 2,
        "invalid cgroup CPU deltas",
    )
    return _int(user + system, 1)


def _cpus(raw):
    # Kernel produces canonical sorted, disjoint intervals. Keep intervals, not
    # a potentially huge set of CPU indices.
    _require(
        bool(re.fullmatch(r"\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*", raw)),
        "invalid effective cpuset",
    )
    result = []
    for section in raw.split(","):
        lo, _, hi = section.partition("-")
        start, end = int(lo), int(hi or lo)
        _require(
            start <= end and (not result or start > result[-1][1] + 1),
            "invalid CPU intervals",
        )
        result.append((start, end))
    return result


def _hierarchy_limits(rows, profile):
    cpu_limits, memory_limits = [], []
    old_set = None
    for i, row in enumerate(rows):
        text = row["cpuset"].decode("ascii").strip()
        new_set = _cpus(text)
        if old_set is not None:
            _require(
                all(
                    any(left <= lo <= hi <= right for left, right in old_set)
                    for lo, hi in new_set
                ),
                "child effective cpuset is outside ancestor",
            )
        old_set = new_set
        if i == 0:
            continue
        cpu = row["cpuMax"].decode("ascii").strip()
        mem = row["memoryMax"].decode("ascii").strip()
        _require(
            re.fullmatch(r"(max|[1-9][0-9]*) [1-9][0-9]*", cpu),
            "invalid ancestor CPU quota",
        )
        _require(re.fullmatch(r"max|[1-9][0-9]*", mem), "invalid ancestor memory limit")
        quota, period = cpu.split()
        if quota != "max":
            cpu_limits.append(Fraction(int(quota), int(period)))
        if mem != "max":
            memory_limits.append(int(mem))
        if i == len(rows) - 1:
            _require(
                cpu == profile["cpuMax"]
                and mem == profile["memoryMax"]
                and text == profile["cpuset"],
                "leaf resource controls differ from plan",
            )
    quota, period = profile["cpuMax"].split()
    _require(
        cpu_limits
        and memory_limits
        and min(cpu_limits) == Fraction(int(quota), int(period))
        and min(memory_limits) == int(profile["memoryMax"]),
        "effective ancestor resource controls differ from plan",
    )


def _process_identity(pid):
    # The comm field may contain whitespace and ')'; field 22 is starttime.
    path = _PROC / str(pid)
    text = (path / "stat").read_bytes()
    prefix, middle, fields = text.rpartition(b")")
    fields = fields.split()
    _require(
        middle
        and prefix.startswith(f"{pid} (".encode())
        and len(fields) >= 20
        and fields[0] not in (b"Z", b"X", b"x")
        and fields[19].isdigit(),
        "worker is missing, dead or has malformed proc stat",
    )
    return int(fields[19])


def _membership(pid):
    raw = (_PROC / str(pid) / "cgroup").read_bytes()
    lines = raw.decode("ascii").splitlines()
    _require(
        len(lines) == 1 and lines[0].startswith("0::/"), "unsupported cgroup membership"
    )
    group = lines[0][3:]
    posix = PurePosixPath(group)
    _require(
        str(posix) == group and ".." not in posix.parts and not group.startswith("//"),
        "noncanonical cgroup membership",
    )
    return group, raw


def _verify_affinity(pid, expected):
    tasks = _PROC / str(pid) / "task"
    tids = {int(path.name) for path in tasks.iterdir() if path.name.isdecimal()}
    _require(pid in tids, "worker task roster is missing its process leader")
    expected_count = sum(hi - lo + 1 for lo, hi in expected)
    for tid in tids:
        affinity = os.sched_getaffinity(tid)
        _require(
            len(affinity) == expected_count
            and all(any(lo <= cpu <= hi for lo, hi in expected) for cpu in affinity),
            "worker thread effective CPU affinity differs from plan",
        )


def _rss(pid):
    raw = (_PROC / str(pid) / "smaps_rollup").read_bytes()
    match = re.findall(rb"^Rss:\s+([0-9]+) kB$", raw, re.MULTILINE)
    _require(len(match) == 1, "cannot measure worker RSS through smaps_rollup")
    return int(match[0]) * 1024


def _visible_cgroup_mount():
    mount = str(_CGROUP)
    rows = []
    for line in (_PROC / "self" / "mountinfo").read_text(encoding="utf-8").splitlines():
        head, _, tail = line.partition(" - ")
        head = head.split()
        _require(len(head) >= 6 and tail, "cannot establish cgroup mount identity")
        if head[4] == mount:
            rows.append((head[0], head[2], head[3], tail.split()[0]))
    _require(
        len(rows) == 1 and rows[0][2:] == ("/", "cgroup2"),
        "full cgroup-v2 mount required",
    )
    _require(
        not any(
            (_CGROUP / name).exists()
            for name in ("cpu.max", "memory.max", "cgroup.type")
        ),
        "cgroup mount appears to hide real ancestors",
    )
    return rows[0]


class Collector:
    """Capture cgroup evidence in a new run-local `kernel/` directory.

    `begin()` is after warmup/drain and `end()` after the measured-drain
    acknowledgment. Both return CLOCK_MONOTONIC ns anchors. `finish()` takes
    hashed run-local input descriptors; no caller booleans are accepted as proof.
    Driver must call `close()` in a finally block.
    """

    def __init__(self, run_dir, job, cgroup, workers, excluded_pids):
        _require(
            sys.platform.startswith("linux"),
            "read-only cgroup-v2 collection requires Linux",
        )
        _require(
            job.get("scope") == "full-request" and job.get("variant") in _ROLES,
            "collector supports full-request jobs only",
        )
        cgroup = Path(cgroup)
        _require(
            cgroup.is_absolute()
            and _CGROUP in cgroup.parents
            and cgroup.resolve(strict=True) == cgroup
            and ".." not in cgroup.parts
            and all(
                re.fullmatch(r"[A-Za-z0-9_.-]+", part)
                for part in cgroup.relative_to(_CGROUP).parts
            ),
            "expected explicit canonical serving leaf under /sys/fs/cgroup",
        )
        self.run_dir = Path(run_dir).resolve(strict=True)
        self.job = _json(_encoding(job))
        self.cpus = _cpus(self.job["profile"]["cpuset"])
        self.cgroup = cgroup
        self.group = "/" + self.cgroup.relative_to(_CGROUP).as_posix()
        self.ancestors = list(
            reversed(self.cgroup.parents[: len(self.cgroup.relative_to(_CGROUP).parts)])
        )
        self.ancestors.append(self.cgroup)
        self.workers = {}
        for pid, (role, digest) in workers.items():
            self.workers[_pid(pid)] = (role, _hex(digest))
        _require(
            {role for role, _ in self.workers.values()} == _ROLES[self.job["variant"]],
            "incorrect worker roles for variant",
        )
        self.excluded = {_pid(pid) for pid in excluded_pids} | {os.getpid()}
        _require(
            len(self.excluded) > 1 and not (self.workers.keys() & self.excluded),
            "expected separate driver/client and mock outside worker roster",
        )
        self.kernel = self.run_dir / "kernel"
        self.kernel.mkdir(mode=0o700)
        self._stop = threading.Event()
        self._thread = None
        self._failure = None
        self._before = self._after = None
        self._claimed = set()
        self._rss_samples = []
        self._identity = None
        self._finished = False

    def _save(self, name, raw):
        path = self.kernel / name
        with path.open("xb") as output:
            output.write(raw)
        return {"file": "kernel/" + name, "sha256": _sha(raw), "bytes": len(raw)}

    def _save_json(self, name, obj):
        return self._save(name, _encoding(obj))

    def _roster(self):
        raw = (self.cgroup / "cgroup.procs").read_bytes()
        tokens = raw.decode("ascii").split()
        _require(
            all(p.isdecimal() for p in tokens)
            and len(tokens) == len(self.workers)
            and set(map(int, tokens)) == self.workers.keys(),
            "unrostered or missing workers",
        )
        stat = (self.cgroup / "cgroup.stat").read_bytes()
        _require(
            _counters(stat).get("nr_descendants") == 0, "serving cgroup is not a leaf"
        )
        outside = {}
        for pid in self.excluded:
            group, membership = _membership(pid)
            _require(
                group != self.group and not group.startswith(self.group + "/"),
                "excluded process inside serving cgroup",
            )
            outside[pid] = (_process_identity(pid), membership)
        return raw, stat, outside

    def _snapshot(self, name):
        mount = _visible_cgroup_mount()
        controls, rows, ids = [], [], []
        for i, ancestor in enumerate(self.ancestors):
            status = ancestor.stat()
            ids.append((status.st_dev, status.st_ino))
            rel = ancestor.relative_to(_CGROUP).as_posix()
            row = {"path": "/" if i == 0 else "/" + rel}
            control = {}
            for key, name_on_disk in _CONTROLS.items():
                raw = (
                    None
                    if i == 0 and key != "cpuset"
                    else (ancestor / name_on_disk).read_bytes()
                )
                control[key] = raw
                row[key] = (
                    None
                    if raw is None
                    else self._save(f"{name}-{i}-{name_on_disk}", raw)
                )
            controls.append(control)
            rows.append(row)
        _hierarchy_limits(controls, self.job["profile"])
        procs, cgroup_stat, outside = self._roster()
        identities, worker_rows = {}, []
        for pid, (role, expected_hash) in sorted(self.workers.items()):
            identity = _process_identity(pid)
            group, raw = _membership(pid)
            _require(group == self.group, "worker outside serving cgroup")
            executable = _PROC / str(pid) / "exe"
            before = executable.stat()
            digest = _sha_stream(executable)
            after = executable.stat()
            _require(
                (before.st_dev, before.st_ino) == (after.st_dev, after.st_ino)
                and identity == _process_identity(pid)
                and _membership(pid)[0] == self.group,
                "worker changed during executable observation",
            )
            _require(
                digest == expected_hash,
                "live worker executable differs from approved build",
            )
            _verify_affinity(pid, self.cpus)
            identities[pid] = (identity, before.st_dev, before.st_ino, digest)
            worker_rows.append(
                {
                    "pid": pid,
                    "role": role,
                    "binarySha256": digest,
                    "procCgroup": self._save(f"{name}-proc-{pid}-cgroup", raw),
                }
            )
        snapshot = {
            "hierarchy": self._save_json(
                f"{name}-hierarchy.json",
                {"schemaVersion": 1, "servingCgroup": self.group, "ancestors": rows},
            ),
            "workers": self._save_json(
                f"{name}-workers.json",
                {
                    "schemaVersion": 1,
                    "cgroupProcs": self._save(f"{name}-cgroup.procs", procs),
                    "cgroupStat": self._save(f"{name}-cgroup.stat", cgroup_stat),
                    "workers": worker_rows,
                },
            ),
            "leaf": {key: rows[-1][key] for key in _CONTROLS},
        }
        identity = (mount, ids, controls, identities, outside)
        snapshot["placement"] = self._save_json(
            f"{name}-placement.json",
            {
                "schemaVersion": 1,
                "job": self.job,
                "mount": mount,
                "directoryIdentities": ids,
                "workers": identities,
                "excluded": {
                    pid: (start, raw.decode("ascii"))
                    for pid, (start, raw) in outside.items()
                },
            },
        )
        return snapshot, identity

    def _assert_placement(self):
        for i, ancestor in enumerate(self.ancestors):
            status = ancestor.stat()
            _require(
                (status.st_dev, status.st_ino) == self._identity[1][i],
                "cgroup ancestor replaced while measuring",
            )
            for key, name in _CONTROLS.items():
                before = self._identity[2][i][key]
                if before is not None:
                    _require(
                        (ancestor / name).read_bytes() == before,
                        "cgroup controls changed while measuring",
                    )

    def _sample(self):
        started = time.monotonic_ns()
        self._assert_placement()
        _, _, outside = self._roster()
        _require(
            outside == self._identity[4], "excluded process changed during measurement"
        )
        values = {}
        for pid in self.workers:
            start, device, inode, _ = self._identity[3][pid]
            executable = (_PROC / str(pid) / "exe").stat()
            _require(
                start == _process_identity(pid)
                and (device, inode) == (executable.st_dev, executable.st_ino)
                and _membership(pid)[0] == self.group,
                "worker identity or placement changed",
            )
            _verify_affinity(pid, self.cpus)
            values[pid] = _rss(pid)
        self._rss_samples.append(
            {"startNs": started, "endNs": time.monotonic_ns(), "rssBytes": values}
        )

    def _sampling(self):
        try:
            while not self._stop.wait(0.025):
                self._sample()
        except (OSError, ValueError) as error:
            self._failure = error

    def begin(self):
        _require(
            self._before is None and not self._stop.is_set(),
            "collector cannot begin twice",
        )
        self._before, self._identity = self._snapshot("before")
        self._sample()  # Validate smaps and worker identities before traffic starts.
        raw = (self.cgroup / "cpu.stat").read_bytes()
        self.start_ns = time.monotonic_ns()
        self._before["cpu"] = self._save("before-cpu.stat", raw)
        self._before["counters"] = _counters(raw)
        self._thread = threading.Thread(
            target=self._sampling, name="benchmark-rss", daemon=True
        )
        self._thread.start()
        return self.start_ns

    def end(self):
        _require(
            self._before is not None
            and self._after is None
            and not self._stop.is_set(),
            "collector end requires one active measurement",
        )
        self.end_ns = time.monotonic_ns()
        raw = (self.cgroup / "cpu.stat").read_bytes()
        self.close()
        if self._failure is not None:
            raise EvidenceError(
                "kernel sampling failed during measurement"
            ) from self._failure
        self._after, identity = self._snapshot("after")
        _require(
            self._identity == identity, "cgroup hierarchy, workers or exclusion changed"
        )
        self._after["cpu"] = self._save("after-cpu.stat", raw)
        self._after["counters"] = _counters(raw)
        self.total_cpu = _cpu_delta(self._before["counters"], self._after["counters"])
        return self.end_ns

    def close(self):
        self._stop.set()
        if self._thread is not None:
            self._thread.join()
            self._thread = None

    def _input(self, desc):
        relative = desc["file"]
        path = Path(relative)
        _require(
            isinstance(relative, str)
            and path.parts
            and not path.anchor
            and ".." not in path.parts,
            "evidence inputs must be run-local relative files",
        )
        path = self.run_dir / path
        resolved = path.resolve(strict=True)
        _require(
            resolved == path
            and self.run_dir in resolved.parents
            and self.kernel not in resolved.parents
            and path.is_file(),
            "evidence input escaped its run or is not a regular file",
        )
        with path.open("rb") as handle:
            status = os.fstat(handle.fileno())
            identity = (status.st_dev, status.st_ino)
            _require(
                stat.S_ISREG(status.st_mode)
                and status.st_nlink == 1
                and identity not in self._claimed,
                "multiple evidence owners cannot reuse the same input file",
            )
            _require(
                0 < status.st_size <= _MAX_OBSERVATION_BYTES,
                "unsupported source evidence size",
            )
            raw = handle.read(status.st_size + 1)
            current = path.stat()
            _require(
                (current.st_dev, current.st_ino) == identity
                and current.st_size == len(raw)
                and current.st_mtime_ns == status.st_mtime_ns,
                "source evidence changed during collection",
            )
        _require(
            _sha(raw) == _hex(desc["sha256"])
            and ("bytes" not in desc or len(raw) == _int(desc["bytes"])),
            "evidence input descriptor mismatch",
        )
        self._claimed.add(identity)
        return raw

    def _envelope(self, desc, source):
        obj = _json(self._input(desc))
        _require(
            obj["schemaVersion"] == 1
            and obj["job"] == self.job
            and obj["source"] == source,
            "unbound or misattributed runtime evidence",
        )
        return obj

    def _traces(self, witnesses, request_ids):
        _require(
            set(witnesses) == _WITNESS.keys(),
            "missing or extra runtime evidence source",
        )
        if self.job["variant"] != "go-uds":
            _require(
                witnesses["ipcTrace"] is None,
                "unexpected IPC evidence for non-IPC variant",
            )
        policy = {}
        for key, source in _WITNESS.items():
            if key == "ipcTrace" and self.job["variant"] != "go-uds":
                continue
            obj = self._envelope(witnesses[key], source)
            _require(
                obj["phase"] == "measured",
                "runtime witness is not from the measured phase",
            )
            seen = set()
            for row in obj["requests"]:
                rid, case, route = (
                    _label(row["id"]),
                    _label(row["case"]),
                    _label(row["route"]),
                )
                _require(
                    rid in request_ids and request_ids[rid] == case and rid not in seen,
                    "wrong or duplicate runtime witness request",
                )
                seen.add(rid)
                if key == "requestPolicy":
                    _require(
                        row["decision"] in ("allow", "deny"),
                        "missing actual request policy decision",
                    )
                    policy[rid] = (route, row["decision"])
                else:
                    _require(
                        policy[rid][0] == route,
                        "runtime owners disagree on observed request route",
                    )
                    if key == "durableAccounting":
                        if row["outcome"] == "committed":
                            # SQLite may commit multiple correlated requests in one transaction.
                            _label(row["transactionId"])
                            _require(
                                isinstance(row["rawUsage"], dict) and row["rawUsage"],
                                "invalid durable usage transaction",
                            )
                        else:
                            _require(
                                row["outcome"] == "no-write"
                                and row["transactionId"] is None
                                and row["rawUsage"] is None,
                                "invalid no-write accounting witness",
                            )
                    else:
                        go_pid, node_pid = _pid(row["goPid"]), _pid(row["nodePid"])
                        _require(
                            self.workers.get(go_pid, (None,))[0] == "go"
                            and self.workers.get(node_pid, (None,))[0] == "node",
                            "IPC peers are not the measured workers",
                        )
                        minimum = int(policy[rid][1] == "allow")
                        _int(row["sentFrames"], minimum)
                        _int(row["receivedFrames"], minimum)
            _require(seen == request_ids.keys(), f"incomplete measured {key} evidence")

    def _metrics(self, desc, lifecycle):
        metrics = self._envelope(desc, "worker-instrumentation")
        start, end = _ns(metrics["startNs"]), _ns(metrics["endNs"])
        _require(
            self.start_ns
            <= start
            <= lifecycle["measuredStartNs"]
            < lifecycle["measuredDrainedNs"]
            <= end
            <= self.end_ns,
            "instrumentation does not enclose measured requests and drain",
        )
        phases = dict.fromkeys(_PHASES, 0)
        allocated = 0
        seen = set()
        methods = {"allocations": [], "phaseAttribution": []}
        for row in metrics["workers"]:
            pid = _pid(row["pid"])
            _require(
                pid in self.workers and pid not in seen,
                "missing or unknown instrumented worker",
            )
            seen.add(pid)
            role, _ = self.workers[pid]
            allocation = row["allocations"]
            delta = _int(allocation["after"]) - _int(allocation["before"])
            _require(delta >= 0, "allocation counter regressed")
            allocated += delta
            methods["allocations"].append(
                f"{role}({pid}): {_label(allocation['method'])}"
            )
            phase = row["phaseCpuUs"]
            methods["phaseAttribution"].append(
                f"{role}({pid}): {_label(phase['method'])}"
            )
            _require(
                set(phase["before"]) == set(phase["after"]) == set(_PHASES),
                "missing measured phase CPU counter",
            )
            for key in phases:
                delta = _int(phase["after"][key]) - _int(phase["before"][key])
                _require(delta >= 0, "phase CPU counter regressed")
                phases[key] += delta
        _require(
            seen == self.workers.keys() and sum(phases.values()) <= self.total_cpu,
            "phase attribution exceeds measured CPU or omits workers",
        )
        phases["other"] += self.total_cpu - sum(phases.values())
        methods["phaseAttribution"].append("unassigned cgroup CPU retained in other")
        samples = [
            row
            for row in self._rss_samples
            if self.start_ns <= row["startNs"] <= row["endNs"] <= self.end_ns
        ]
        _require(samples, "no complete in-window RSS sample; peak is unsupported")
        rss = self._save_json(
            "rss.json", {"schemaVersion": 1, "job": self.job, "samples": samples}
        )
        return {
            "peakRssBytes": _int(
                max(sum(row["rssBytes"].values()) for row in samples), 1
            ),
            "allocatedBytes": _int(allocated),
            "phaseCpuUs": phases,
            "metricMethods": {
                "rss": "peak sampled sum of /proc/PID/smaps_rollup Rss; 25 ms poll, "
                "non-atomic process sweep, may miss peaks, includes shared pages per process",
                **{key: "; ".join(values) for key, values in methods.items()},
            },
        }, rss

    def finish(self, observed_profile, witnesses, metrics, isolation, *, request_ids):
        _require(
            self._after is not None
            and hasattr(self, "total_cpu")
            and not self._finished,
            "no completed unpublished kernel measurement",
        )
        self._finished = True
        _require(
            isinstance(request_ids, dict)
            and all(_label(key) and _label(case) for key, case in request_ids.items())
            and dict(Counter(request_ids.values())) == self.job["counts"],
            "measured request IDs do not match scheduled counts",
        )
        _require(set(observed_profile) == _PROFILE, "incomplete observed profile")
        for key, desc in observed_profile.items():
            raw = self._input(desc)
            _require(
                raw and _sha(raw) == self.job["profile"][key + "Sha256"],
                "observed profile differs from plan",
            )
        lifecycle = self._envelope(isolation, "approved-runtime-attestation")
        _require(
            all(lifecycle[key] is True for key in _ISOLATION)
            and _label(lifecycle["reviewer"])
            and lifecycle["measuredRequests"] == request_ids
            and _int(lifecycle["warmupCompleted"]) == self.job["warmupRequests"]
            and _ns(lifecycle["warmupDrainedNs"]) <= self.start_ns < self.end_ns
            and _ns(lifecycle["measuredStartNs"]) < _ns(lifecycle["measuredDrainedNs"]),
            "unsupported runtime isolation, warmup, or drain attestation",
        )
        self._traces(witnesses, request_ids)
        result, rss = self._metrics(metrics, lifecycle)
        effects = self._save_json(
            "runtime.json",
            {
                "schemaVersion": 1,
                "job": self.job,
                "transport": "local-http-plus-af-unix"
                if self.job["variant"] == "go-uds"
                else "local-http",
                **witnesses,
            },
        )
        result["isolationProof"] = self._save_json(
            "isolation.json",
            {
                "schemaVersion": 1,
                "kind": "cgroup-v2-local-run",
                "reviewer": lifecycle["reviewer"],
                "job": self.job,
                **{key: lifecycle[key] for key in _ISOLATION},
                "allWorkersCounted": True,
                "clientAndMockExcluded": True,
                "unchangedEffectiveCgroup": True,
                "buildIdentityVerified": True,
                "scopeVerified": True,
                "approvedRuntimeAttestation": isolation,
                "instrumentation": metrics,
                "rssSamples": rss,
                "window": {"startNs": self.start_ns, "endNs": self.end_ns},
                **self._before["leaf"],
                "cpuStatBefore": self._before["cpu"],
                "cpuStatAfter": self._after["cpu"],
                "hierarchyBefore": self._before["hierarchy"],
                "hierarchyAfter": self._after["hierarchy"],
                "workersBefore": self._before["workers"],
                "workersAfter": self._after["workers"],
                "placementBefore": self._before["placement"],
                "placementAfter": self._after["placement"],
                "observedProfile": observed_profile,
                "runtimeEffects": effects,
            },
        )
        return result
