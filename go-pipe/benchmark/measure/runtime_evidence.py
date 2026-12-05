"""Validate cgroup topology and distinguish full-request from replay evidence."""

import re
from fractions import Fraction
from pathlib import PurePosixPath


def read_hierarchy(root, descriptor, expected_profile, artifact, read_json, require):
    snapshot = read_json(artifact(root, descriptor))
    require(snapshot["schemaVersion"] == 1, "invalid cgroup hierarchy schema")
    names = []
    quotas = []
    memories = []
    placement = []
    for row in snapshot["ancestors"]:
        name = row["path"]
        require(
            name.startswith("/")
            and str(PurePosixPath(name)) == name
            and ".." not in PurePosixPath(name).parts
            and (
                name == "/"
                if not names
                else str(PurePosixPath(name).parent) == names[-1] and name != "/"
            ),
            "cgroup hierarchy must list every ancestor from root to serving cgroup",
        )
        names.append(name)
        if name == "/":
            # The cgroup-v2 root has no cpu.max or memory.max files.
            require(
                row["cpuMax"] is None and row["memoryMax"] is None,
                "root controls must be absent",
            )
            quota, period, memory = "max", "root", "max"
        else:
            quota, period = (
                artifact(root, row["cpuMax"]).read_text(encoding="ascii").split()
            )
            require(
                (quota == "max" or re.fullmatch(r"[1-9][0-9]*", quota))
                and re.fullmatch(r"[1-9][0-9]*", period),
                "invalid ancestor CPU quota",
            )
            memory = (
                artifact(root, row["memoryMax"]).read_text(encoding="ascii").strip()
            )
            require(
                memory == "max" or re.fullmatch(r"[1-9][0-9]*", memory),
                "invalid ancestor memory quota",
            )
        cpuset = artifact(root, row["cpuset"]).read_text(encoding="ascii").strip()
        require(re.fullmatch(r"[0-9,-]+", cpuset), "invalid ancestor effective CPU set")
        if quota != "max":
            quotas.append(Fraction(int(quota), int(period)))
        if memory != "max":
            memories.append(int(memory))
        placement.append((quota, period, cpuset, memory))
    require(
        len(names) > 1 and names[-1] == snapshot["servingCgroup"],
        "missing dedicated serving cgroup",
    )
    planned_quota, planned_period = expected_profile["cpuMax"].split()
    require(
        placement[-1]
        == (
            planned_quota,
            planned_period,
            expected_profile["cpuset"],
            expected_profile["memoryMax"],
        )
        and min(quotas) == Fraction(int(planned_quota), int(planned_period))
        and min(memories) == int(expected_profile["memoryMax"]),
        "effective ancestor quota/placement mismatch",
    )
    return names, placement


def read_workers(root, descriptor, serving_group, roles, artifact, read_json, require):
    snapshot = read_json(artifact(root, descriptor))
    require(snapshot["schemaVersion"] == 1, "invalid worker roster schema")
    workers = {}
    for item in snapshot["workers"]:
        pid, role = item["pid"], item["role"]
        require(
            type(pid) is int and pid > 0 and pid not in workers and role in roles,
            "invalid worker in serving cgroup",
        )
        membership = (
            artifact(root, item["procCgroup"]).read_text(encoding="ascii").splitlines()
        )
        require(membership == [f"0::{serving_group}"], "worker outside measured cgroup")
        require(
            re.fullmatch(r"[0-9a-f]{64}", item["binarySha256"]),
            "worker binary digest missing",
        )
        workers[pid] = (role, item["binarySha256"])
    require(
        {role for role, _ in workers.values()} == roles,
        "incomplete serving worker roles",
    )
    group_stat = (
        artifact(root, snapshot["cgroupStat"]).read_text(encoding="ascii").splitlines()
    )
    require(
        group_stat.count("nr_descendants 0") == 1,
        "serving leaf cgroup must not contain subgroups",
    )
    pids = artifact(root, snapshot["cgroupProcs"]).read_text(encoding="ascii").split()
    require(
        all(p.isdecimal() for p in pids)
        and len(pids) == len(workers)
        and set(map(int, pids)) == workers.keys(),
        "serving cgroup has unrostered or missing processes",
    )
    return workers


def verify_runtime(root, proof, job, artifact, read_json, require):
    before = read_hierarchy(
        root, proof["hierarchyBefore"], job["profile"], artifact, read_json, require
    )
    after = read_hierarchy(
        root, proof["hierarchyAfter"], job["profile"], artifact, read_json, require
    )
    require(before == after, "cgroup hierarchy/resource placement changed during run")
    role = {
        "slim": {"node"},
        "gdoa-coalesced": {"node"},
        "go-uds": {"node", "go"},
        "go-pure-replay": {"go"},
        "go-uds-replay": {"go"},
    }[job["variant"]]
    workers_before = read_workers(
        root, proof["workersBefore"], before[0][-1], role, artifact, read_json, require
    )
    workers_after = read_workers(
        root, proof["workersAfter"], after[0][-1], role, artifact, read_json, require
    )
    require(
        workers_before == workers_after,
        "serving worker identity/placement changed during run",
    )
    for profile_key in ("traffic", "logging", "db", "policy", "host"):
        observed = proof["observedProfile"][profile_key]
        artifact(root, observed)
        require(
            observed["sha256"] == job["profile"][f"{profile_key}Sha256"],
            f"observed runtime {profile_key} differs from planned profile",
        )
    runtime = read_json(artifact(root, proof["runtimeEffects"]))
    require(
        runtime["schemaVersion"] == 1 and runtime["job"] == job,
        "unbound runtime scope evidence",
    )
    require(
        runtime["transport"]
        == {
            "slim": "local-http",
            "gdoa-coalesced": "local-http",
            "go-uds": "local-http-plus-af-unix",
            "go-pure-replay": "in-process",
            "go-uds-replay": "af-unix",
        }[job["variant"]],
        "wrong measured transport",
    )
    for field in ("requestPolicy", "durableAccounting", "ipcTrace"):
        expected = (
            field != "ipcTrace"
            and job["scope"] == "full-request"
            or (field == "ipcTrace" and job["variant"] in {"go-uds", "go-uds-replay"})
        )
        witness = runtime[field]
        if expected:
            require(
                artifact(root, witness).stat().st_size > 0,
                f"missing observed {field} evidence",
            )
        else:
            require(witness is None, f"unexpected {field} in {job['scope']} scope")
    # Names are job-local; the effective resource values must agree across jobs.
    return before[1]
