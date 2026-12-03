#!/usr/bin/env python3
"""Offline #72 evaluator and opt-in orchestration for approved local adapters."""

import argparse
import hashlib
import json
import math
import os
import random
import re
import signal
import statistics
import subprocess
import sys
from fractions import Fraction
from pathlib import Path

from golden_evidence import ORACLE_REF, verify_go, verify_node
from runtime_evidence import verify_runtime

FULL = ("slim", "gdoa-coalesced", "go-uds")
REPLAY = ("go-pure-replay", "go-uds-replay")
ALL = FULL + REPLAY
MIX = "__mix__"
REQUIRED_EDGE_CASES = {
    "autoclaw-queue",
    "autoclaw-estimated-edge",
    "autoclaw-duplicate-done-edge",
    "autoclaw-tool-alias-edge",
    "chat-to-responses-tool-think-edge",
    "chat-to-responses-truncated-edge",
}
SHA = re.compile(r"[0-9a-f]{64}")
ID = re.compile(r"[a-z][a-z0-9-]{0,79}")


class Invalid(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise Invalid(message)


def unique(pairs):
    obj = {}
    for key, value in pairs:
        require(key not in obj, f"duplicate JSON key: {key}")
        obj[key] = value
    return obj


def decode_json(text):
    def nonfinite(value):
        raise Invalid(f"non-finite JSON number: {value}")

    return json.loads(text, object_pairs_hook=unique, parse_constant=nonfinite)


def read_json(path):
    return decode_json(path.read_text(encoding="utf-8"))


def integer(value, label, minimum=0):
    require(type(value) is int and minimum <= value <= 2**53 - 1, label)
    return value


def digest(value, label):
    require(isinstance(value, str) and SHA.fullmatch(value), label)
    return value


def contained(root, relative):
    require(isinstance(relative, str) and relative, "missing artifact path")
    path = Path(relative)
    require(
        not path.is_absolute() and not path.anchor, "artifact path must be relative"
    )
    result = (root / path).resolve()
    require(root in result.parents, "artifact path escapes approved local root")
    require(result.is_file(), f"artifact missing: {relative}")
    return result


def sha_file(path):
    fingerprint = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(128 * 1024), b""):
            fingerprint.update(chunk)
    return fingerprint.hexdigest()


def artifact(root, descriptor):
    path = contained(root, descriptor["file"])
    require(
        sha_file(path) == digest(descriptor["sha256"], "invalid artifact SHA-256"),
        f"artifact hash mismatch: {descriptor['file']}",
    )
    if "bytes" in descriptor:
        require(
            path.stat().st_size == integer(descriptor["bytes"], "artifact byte count"),
            "artifact size mismatch",
        )
    return path


def receipt(root, descriptor, expected):
    obj = read_json(artifact(root, descriptor))
    require(
        type(obj["schemaVersion"]) is int
        and obj["schemaVersion"] == 1
        and all(
            (obj.get(k) is v if isinstance(v, bool) else obj.get(k) == v)
            for k, v in expected.items()
        ),
        f"unbound or unapproved receipt: {descriptor['file']}",
    )
    require(
        isinstance(obj["reviewer"], str) and obj["reviewer"].strip(), "missing reviewer"
    )
    return obj


def load_plan(path):
    root = path.parent
    plan = read_json(path)
    require(
        plan["schemaVersion"] == 1 and plan["environment"] == "isolated-local-replay",
        "expected isolated local plan schema version 1",
    )
    repetitions = integer(plan["rounds"], "at least three measured rounds required", 3)
    warmups = integer(plan["warmupRequests"], "warm-up required", 1)
    concurrency = integer(plan["concurrency"], "positive concurrency required", 1)
    seed = integer(plan["seed"], "schedule seed")
    require(repetitions <= 100 and warmups <= 100000, "excessive rounds or warm-up")
    require(
        1 <= integer(plan["timeoutSeconds"], "adapter timeout") <= 3600,
        "invalid adapter timeout",
    )
    profile = plan["profile"]
    for field in ("traffic", "logging", "db", "policy", "host"):
        descriptor = plan["profileArtifacts"][field]
        require(
            profile[f"{field}Sha256"] == descriptor["sha256"],
            f"unbound profile field: {field}",
        )
        artifact(root, descriptor)
    cpu = profile["cpuMax"].split()
    require(
        len(cpu) == 2 and all(re.fullmatch(r"[1-9][0-9]*", x) for x in cpu),
        "finite positive cgroup v2 quota and period required",
    )
    require(re.fullmatch(r"[0-9,-]+", profile["cpuset"]), "effective CPU set required")
    require(
        re.fullmatch(r"[1-9][0-9]*", profile["memoryMax"]), "finite memory.max required"
    )
    require(
        integer(profile["nodeCoalesceUs"], "explicit Node coalescing", 1) <= 3000,
        "Node coalescing exceeds 3ms",
    )
    require(
        integer(profile["goCoalesceUs"], "explicit Go coalescing", 1) <= 3000,
        "Go coalescing exceeds 3ms",
    )

    manifest = artifact(root, plan["fixtures"])
    fixtures = read_json(manifest)
    require(fixtures["schemaVersion"] == 1, "unsupported fixture schema")
    cases = {}
    for case in fixtures["cases"]:
        case_id = case["id"]
        require(
            ID.fullmatch(case_id) and case_id not in cases,
            "invalid or duplicate fixture id",
        )
        require(
            ID.fullmatch(case["route"]),
            "invalid fixture route identifier",
        )
        require(
            case["origin"] in ("synthetic", "authorized-redacted"),
            "unsupported fixture origin",
        )
        require(
            case["usageSource"] in ("reported", "estimated", "none"),
            "unsupported usage source",
        )
        for field in ("promptBytes", "contentFrames", "upstreamChunks"):
            integer(case[field], f"invalid {field}")
        if case["usageSource"] == "reported":
            integer(case["outputTokens"], "reported usage requires actual tokens", 1)
        else:
            require(
                case["outputTokens"] is None,
                "no actual token count when usage is not reported",
            )
        integer(case["expectedStatus"], "invalid expected status", 100)
        require(
            case["purpose"] in ("measure", "queue", "edge"), "invalid fixture purpose"
        )
        for field in ("request", "upstream", "chunks"):
            integer(case[field]["bytes"], f"fixture {field} bytes")
            artifact(manifest.parent, case[field])
        if "comparison" in case:
            require(
                case["comparison"] == "spec-single-done"
                and case_id == "autoclaw-duplicate-done-edge"
                and case["origin"] == "synthetic"
                and case["route"] == "autoclaw-direct"
                and case["purpose"] == "edge",
                "unsupported semantic divergence exception",
            )
        cases[case_id] = case
    require(cases, "no fixtures")
    lanes = plan["workload"]
    require(
        lanes and set(lanes) <= cases.keys(), "workload references unknown fixtures"
    )
    for case_id, lane in lanes.items():
        integer(
            lane["requests"], f"too few requests for {case_id}", max(2, concurrency)
        )
        integer(lane["mixCount"], f"invalid mix count for {case_id}", 1)
        require(type(lane["eligible"]) is bool, "eligibility must be explicit")
        fixture = cases[case_id]
        require("comparison" not in fixture, "known Spec divergence is non-timed only")
        if lane["eligible"]:
            require(
                fixture["usageSource"] == "reported"
                and fixture["route"] in ("autoclaw-direct", "chat-responses")
                and fixture["upstreamChunks"] > 0
                and fixture["expectedStatus"] == 200
                and fixture["purpose"] == "measure",
                "eligible lanes require successful measured fixtures with reported output tokens",
            )
    require(any(lane["eligible"] for lane in lanes.values()), "empty eligible lane set")
    require(
        sum(lane["mixCount"] for lane in lanes.values()) >= concurrency, "mix too small"
    )
    require(type(plan["measureFullMix"]) is bool, "measureFullMix must be explicit")
    for variant in ALL:
        adapter = plan["adapters"][variant]
        require(
            re.fullmatch(r"(?:git:[0-9a-f]{40}|sha256:[0-9a-f]{64})", adapter["ref"]),
            f"{variant}: mutable/unproven revision",
        )
        executable = artifact(root, adapter["executable"])
        require(
            isinstance(adapter["args"], list)
            and all(isinstance(s, str) for s in adapter["args"]),
            "adapter args must be a list of strings",
        )
        require(
            all("://" not in s for s in adapter["args"]),
            "adapter URL arguments are not allowed",
        )
        require(
            executable.suffix.lower() not in (".bat", ".cmd"),
            "shell wrappers not supported",
        )
    return plan, cases, repetitions, seed


def schedule(plan, cases, rounds, seed):
    rng = random.Random(seed)
    # Randomize per block, retaining one observation per variant within the block.
    for index in range(rounds):
        blocks = [(case_id, FULL) for case_id in sorted(plan["workload"])]
        if plan["measureFullMix"]:
            blocks.append((MIX, FULL))
        blocks += [
            (case_id, REPLAY)
            for case_id in sorted(plan["workload"])
            if plan["workload"][case_id]["eligible"]
        ]
        rng.shuffle(blocks)
        for case_id, variants in blocks:
            order = list(variants)
            rng.shuffle(order)
            block_seed = rng.randrange(2**53)
            for variant in order:
                counts = (
                    {k: v["mixCount"] for k, v in plan["workload"].items()}
                    if case_id == MIX
                    else {case_id: plan["workload"][case_id]["requests"]}
                )
                yield {
                    "round": index,
                    "case": case_id,
                    "variant": variant,
                    "counts": counts,
                    "scope": "response-replay" if variant in REPLAY else "full-request",
                    "fixtureHashes": {
                        k: {
                            part: cases[k][part]["sha256"]
                            for part in ("request", "upstream", "chunks")
                        }
                        for k in counts
                    },
                    "profile": plan["profile"],
                    "concurrency": plan["concurrency"],
                    "warmupRequests": plan["warmupRequests"],
                    "seed": block_seed,
                    "ref": plan["adapters"][variant]["ref"],
                    "adapterSha256": plan["adapters"][variant]["executable"]["sha256"],
                }


def evidence_path(evidence, job):
    return evidence / f"r{job['round']:03}-{job['case']}-{job['variant']}"


def jobs(plan, cases, rounds, seed, plan_hash):
    for job in schedule(plan, cases, rounds, seed):
        yield {**job, "schemaVersion": 1, "planSha256": plan_hash}


def orchestrate(path, evidence, plan, cases, rounds, seed):
    require(
        sys.platform.startswith("linux"),
        "runner requires isolated Linux/cgroup v2; analyze is portable",
    )
    root = path.parent
    plan_hash = sha_file(path)
    # An external trusted review approves the exact plan (including every executable
    # hash/argv). It is intentionally separate to avoid a circular plan hash.
    approved = Path(plan["localApprovalFile"])
    approval = read_json(contained(root, str(approved)))
    require(
        approval["schemaVersion"] == 1
        and approval["planSha256"] == plan_hash
        and approval["approvedForLocalExecution"] is True
        and approval["noProductionOrExternalNetwork"] is True
        and approval["sandboxEgressDisabled"] is True
        and isinstance(approval["reviewer"], str)
        and approval["reviewer"].strip(),
        "local execution requires approval bound to exact plan",
    )
    require(not evidence.exists(), "evidence directory already exists; never overwrite")
    evidence.mkdir(mode=0o700)
    for job in jobs(plan, cases, rounds, seed, plan_hash):
        require(sha_file(path) == plan_hash, "plan changed after approval")
        run_dir = evidence_path(evidence, job)
        run_dir.mkdir(mode=0o700)
        (run_dir / "job.json").write_text(
            json.dumps(job, indent=2) + "\n", encoding="utf-8"
        )
        adapter = plan["adapters"][job["variant"]]
        executable = artifact(root, adapter["executable"])
        # No inherited credentials or proxy configuration, shell, endpoints, or discovery.
        # The operator is responsible for running in a network-disabled sandbox; arbitrary
        # local executables cannot be sandboxed by an argv convention.
        environment = {
            k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR") if k in os.environ
        }
        environment.update(
            {
                "LC_ALL": "C",
                "TZ": "UTC",
                "HOME": str(run_dir),
                "TMPDIR": str(run_dir),
                "TEMP": str(run_dir),
                "TMP": str(run_dir),
            }
        )
        command = [
            str(executable),
            *adapter["args"],
            "--plan",
            str(path),
            "--job",
            str(run_dir / "job.json"),
            "--evidence",
            str(run_dir),
        ]
        with (
            (run_dir / "stdout.log").open("xb") as out,
            (run_dir / "stderr.log").open("xb") as err,
            subprocess.Popen(
                command,
                cwd=run_dir,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=err,
                shell=False,
                start_new_session=True,
            ) as proc,
        ):
            try:
                code = proc.wait(timeout=plan["timeoutSeconds"])
                if code:
                    raise subprocess.CalledProcessError(code, [str(executable)])
            finally:
                # Kill any same-session workers left after failure, timeout or success.
                # The outer disposable sandbox still owns cleanup of daemonized workers.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
        require(
            (run_dir / "observation.json").is_file(),
            "adapter did not write observation.json",
        )


def cpu_stat(path):
    values = {}
    for line in path.read_text(encoding="ascii").splitlines():
        name, value = line.split()
        require(name not in values and value.isdecimal(), "malformed cpu.stat")
        values[name] = integer(int(value), "invalid cpu.stat counter")
    return values["user_usec"], values["system_usec"], values["usage_usec"]


def percentile(values, q):
    ordered = sorted(values)
    return ordered[math.ceil(len(ordered) * q) - 1]


def observation(run_dir, job, cases):
    obj = read_json(contained(run_dir, "observation.json"))
    require(obj["job"] == job, "run metadata does not match planned job")
    proof = receipt(
        run_dir,
        obj["isolationProof"],
        {
            "kind": "cgroup-v2-local-run",
            "job": job,
            "disposable": True,
            "noExternalNetwork": True,
            "noProductionCredentials": True,
            "allWorkersCounted": True,
            "clientAndMockExcluded": True,
            "warmupExcluded": True,
            "drainedAccountingIncluded": True,
            "unchangedEffectiveCgroup": True,
            "fixtureHashesVerified": True,
            "buildIdentityVerified": True,
            "scopeVerified": True,
        },
    )
    for field in ("cpuMax", "cpuset", "memoryMax"):
        raw = artifact(run_dir, proof[field]).read_text(encoding="ascii").strip()
        require(raw == job["profile"][field], f"cgroup {field} mismatch")
    effective_hierarchy = verify_runtime(
        run_dir, proof, job, artifact, read_json, require
    )
    before = cpu_stat(artifact(run_dir, proof["cpuStatBefore"]))
    after = cpu_stat(artifact(run_dir, proof["cpuStatAfter"]))
    user, system, usage = (b - a for a, b in zip(before, after, strict=True))
    cpu = user + system
    # cgroup counters are microseconds with independent rounding; allow <=2µs.
    require(
        user >= 0 and system >= 0 and cpu > 0 and abs(usage - cpu) <= 2,
        "invalid CPU deltas",
    )
    client = read_json(artifact(run_dir, obj["clientSamples"]))
    require(client["schemaVersion"] == 1, "unsupported client samples")
    counts = dict.fromkeys(job["counts"], 0)
    tokens = chunks = elapsed_for_tokens = 0
    ttft = []
    ids = set()
    for sample in client["requests"]:
        case_id = sample["case"]
        case = cases[case_id]
        request_id = sample["id"]
        require(
            isinstance(request_id, str) and request_id and request_id not in ids,
            "missing/duplicate client request ID",
        )
        ids.add(request_id)
        require(
            sample["success"] is True
            and sample["semanticMatch"] is True
            and type(sample["status"]) is int
            and sample["status"] == case["expectedStatus"],
            "request failed, outcome mismatch, or semantic parity was not verified",
        )
        require(
            sample["usageSource"] == case["usageSource"]
            and type(sample["outputTokens"]) is type(case["outputTokens"])
            and sample["outputTokens"] == case["outputTokens"],
            "missing or mismatched actual token usage",
        )
        require(
            type(sample["upstreamChunks"]) is int
            and sample["upstreamChunks"] == case["upstreamChunks"],
            "mismatched replay segmentation",
        )
        counts[case_id] += 1
        chunks += case["upstreamChunks"]
        elapsed = integer(sample["e2eUs"], "invalid end-to-end latency", 1)
        if sample["outputTokens"] is not None:
            tokens += sample["outputTokens"]
            elapsed_for_tokens += elapsed
        if sample["ttftUs"] is None:
            require(
                sample["outputTokens"] is None,
                "TTFT required when output tokens were reported",
            )
        else:
            first = integer(sample["ttftUs"], "invalid TTFT", 1)
            require(first <= elapsed, "TTFT exceeds end-to-end latency")
            ttft.append(first)
    require(counts == job["counts"], "wrong or missing sample counts")
    request_count = sum(counts.values())
    peak_rss = integer(obj["peakRssBytes"], "missing peak RSS", 1)
    allocations = integer(obj["allocatedBytes"], "missing allocated bytes")
    phases = obj["phaseCpuUs"]
    require(
        set(phases) == {"request", "response", "ipc", "other"},
        "missing exclusive CPU phases",
    )
    phases = {k: integer(v, f"invalid {k} CPU") for k, v in phases.items()}
    require(sum(phases.values()) == cpu, "CPU phases must partition measured CPU")
    require(
        set(obj["metricMethods"]) == {"rss", "allocations", "phaseAttribution"}
        and all(
            isinstance(m, str) and m.strip() for m in obj["metricMethods"].values()
        ),
        "unproven diagnostic metric method",
    )
    return {
        "effectiveCgroupHierarchy": effective_hierarchy,
        "requestCount": request_count,
        "tokens": tokens,
        "upstreamChunks": chunks,
        "cpuUs": cpu,
        "userCpuUs": user,
        "systemCpuUs": system,
        "cpuUsPerRequest": Fraction(cpu, request_count),
        "cpuUsPerToken": Fraction(cpu, tokens) if tokens else None,
        "cpuUsPerUpstreamChunk": Fraction(cpu, chunks) if chunks else None,
        "wallUsPerToken": Fraction(elapsed_for_tokens, tokens) if tokens else None,
        "ttftP95Us": percentile(ttft, 0.95) if ttft else None,
        "ttftP99Us": percentile(ttft, 0.99) if ttft else None,
        "peakRssBytes": peak_rss,
        "allocatedBytes": allocations,
        "phaseCpuUs": phases,
        "metricMethods": obj["metricMethods"],
    }


def summarize(samples):
    fields = (
        "cpuUsPerRequest",
        "cpuUsPerToken",
        "cpuUsPerUpstreamChunk",
        "wallUsPerToken",
        "ttftP95Us",
        "ttftP99Us",
        "peakRssBytes",
        "allocatedBytes",
    )
    summary = {}
    for field in fields:
        values = [s[field] for s in samples if s[field] is not None]
        summary[field] = (
            {
                "min": min(values),
                "median": statistics.median(values),
                "max": max(values),
            }
            if values
            else None
        )
    return summary


def decision(passed, **metrics):
    return {"status": "PASS" if passed else "FAIL", **metrics}


def verify_parity(root, oracle, cases, fixture_hash, refs):
    case_ids = verify_node(
        root, oracle, cases, fixture_hash, artifact, read_json, require
    )
    integration = oracle["integrationRef"]
    require(
        re.fullmatch(r"[0-9a-f]{40}", integration), "invalid pinned integration ref"
    )
    go_json = oracle["goTestJson"]
    build = receipt(
        root,
        oracle["integrationBuild"],
        {
            "kind": "golden-integration-build",
            "integrationRef": integration,
            "fixturesSha256": fixture_hash,
            "goldenReportSha256": oracle["goldenReport"]["sha256"],
            "goTestJsonSha256": go_json["sha256"],
            "refs": refs,
            "cleanCheckoutVerified": True,
            "dedicatedUncachedGoTestVerified": True,
            "candidateBuildMatchesTestedIntegration": True,
        },
    )
    artifact(root, build["sourceBuildEvidence"])
    binding = (
        f"PIPE_GOLDEN_BIND oracleRef={ORACLE_REF} fixturesSha256={fixture_hash} "
        f"goldensSha256={oracle['goldenReport']['sha256']} "
        f"regressionReceiptSha256={oracle['oracleRegressionEvidence']['sha256']} "
        f"integrationRef={integration}"
    )
    passed, outcome = verify_go(
        artifact(root, go_json), case_ids, binding, decode_json, require
    )
    return len(case_ids), passed, outcome


def reduce_gate(plan, cases, runs, root):
    review = plan["review"]
    refs = {variant: plan["adapters"][variant]["ref"] for variant in ALL}
    fixtures = plan["fixtures"]["sha256"]
    oracle = receipt(
        root,
        review["parity"],
        {
            "kind": "post-p1-semantic-parity",
            "refs": refs,
            "fixturesSha256": fixtures,
            "requiredCoverageComplete": True,
            "oraclePostP1Verified": True,
            "applicableByteParityVerified": True,
        },
    )
    tests, passed, golden_outcome = verify_parity(root, oracle, cases, fixtures, refs)
    baseline = receipt(
        root,
        review["coalescedBaseline"],
        {
            "kind": "coalesced-baseline",
            "ref": refs["gdoa-coalesced"],
            "postP1Verified": True,
            "coalescingVerified": True,
            "windowUs": plan["profile"]["nodeCoalesceUs"],
        },
    )
    artifact(root, baseline["coalescingSourceEvidence"])
    mix = receipt(
        root,
        review["mix"],
        {
            "kind": "representative-cpu-mix",
            "basis": "reviewed-effective-lane-and-request-mix",
            "profile": plan["profile"],
            "fixturesSha256": fixtures,
            "workload": plan["workload"],
            "covers100Percent": True,
        },
    )
    artifact(root, mix["effectiveLanePopulationEvidence"])
    lanes = plan["workload"]
    authentic = review["authenticCase"]
    case = cases[authentic]
    require(
        authentic in lanes
        and lanes[authentic]["eligible"]
        and case["route"] == "autoclaw-direct"
        and case["origin"] == "authorized-redacted"
        and 2700 <= case["upstreamChunks"] <= 3300
        and case["usageSource"] == "reported"
        and type(case["outputTokens"]) is int
        and case["outputTokens"] > 0,
        "missing eligible authentic redacted ~3k-chunk AutoClaw direct fixture",
    )
    redaction = receipt(
        root,
        review["redaction"],
        {
            "kind": "authorized-redacted-autoclaw",
            "case": authentic,
            "fixture": case,
            "redactionVerified": True,
            "reportedUnbufferedTokensVerified": True,
        },
    )
    provenance = case["provenance"]
    approval = redaction["authorizedIntakeEvidence"]
    egress = redaction["effectiveEgressEvidence"]
    require(
        provenance["effectiveEgress"] == "direct"
        and provenance["approvalSha256"] == approval["sha256"]
        and provenance["egressEvidenceSha256"] == egress["sha256"],
        "redacted intake provenance hash mismatch",
    )
    intake_path = artifact(root, approval)
    intake = read_json(intake_path)
    artifact(root, egress)
    require(
        intake["schemaVersion"] == 1
        and intake["effectiveEgress"] == "direct"
        and intake["redactionReviewed"] is True
        and intake["origin"] == "authorized-redacted"
        and re.fullmatch(r"[A-Za-z0-9._-]{1,120}", intake["approvalRef"])
        and intake["approvalRef"] == provenance["approvalRef"]
        and intake["usageSource"] == "reported"
        and intake["egressEvidenceSha256"] == egress["sha256"]
        and all(
            intake[field]["sha256"] == case[field]["sha256"]
            and intake[field]["bytes"] == case[field]["bytes"]
            for field in ("upstream", "chunks")
        ),
        "redacted intake/fixture identity mismatch",
    )
    for route in ("autoclaw-direct", "chat-responses"):
        for tier in (200, 3000):
            require(
                any(
                    c["route"] == route
                    and c["purpose"] == "measure"
                    and c["expectedStatus"] == 200
                    and c["promptBytes"] >= 250000
                    and c["outputTokens"] == tier
                    and c["usageSource"] == "reported"
                    for c in cases.values()
                ),
                f"missing {route} 250 KB × {tier} token golden",
            )
    require(
        oracle["queueAndProtocolEdgeCasesVerified"] is True
        and REQUIRED_EDGE_CASES <= cases.keys()
        and cases["autoclaw-queue"].get("expectedStatus") == 429
        and cases["autoclaw-queue"].get("purpose") == "queue"
        and all(
            cases[k].get("purpose") == "edge"
            for k in REQUIRED_EDGE_CASES - {"autoclaw-queue"}
        ),
        "missing queue/protocol edge golden evidence",
    )
    divergences = sorted(
        k for k, c in cases.items() if c.get("comparison") == "spec-single-done"
    )
    require(
        cases.get("autoclaw-duplicate-done-edge", {}).get("comparison")
        == "spec-single-done",
        "missing required duplicate-DONE Spec divergence witness",
    )
    checks = {
        "semantic_goldens": decision(
            golden_outcome == "pass" and passed == tests,
            passed=passed,
            required=tests,
            knownSpecDivergences=divergences,
        )
    }
    if divergences:
        checks["semantic_goldens"]["status"] = "INDETERMINATE"
        checks["semantic_goldens"]["reason"] = (
            "known unresolved Node/Spec difference is not exact semantic parity"
        )
    for mode in REPLAY:
        # Conservative: all repeats must meet the strict threshold, never the fastest repeat alone.
        upper = max(s["cpuUsPerToken"] for s in runs[authentic, mode])
        checks[mode] = decision(upper < 150, upperCpuMsPerToken=upper / 1000)

    def cpu(case_id, mode, stat):
        values = [s["cpuUsPerRequest"] for s in runs[case_id, mode]]
        return stat(values)

    speedups = {
        k: cpu(k, FULL[1], min) / cpu(k, FULL[2], max)
        for k, lane in lanes.items()
        if lane["eligible"]
    }
    checks["eligible_cpu_speedup"] = decision(
        all(v >= Fraction(5, 2) for v in speedups.values()), lowerSpeedupByCase=speedups
    )
    eligible_lower = sum(
        lane["mixCount"] * cpu(k, FULL[1], min)
        for k, lane in lanes.items()
        if lane["eligible"]
    )
    other_upper = sum(
        lane["mixCount"] * cpu(k, FULL[1], max)
        for k, lane in lanes.items()
        if not lane["eligible"]
    )
    coverage = eligible_lower / (eligible_lower + other_upper)
    checks["eligible_cpu_coverage"] = decision(
        coverage >= Fraction(3, 5), lowerBaselineCpuShare=coverage
    )

    if plan["measureFullMix"]:
        upper = cpu(MIX, FULL[2], max) / cpu(MIX, FULL[1], min)
        slim = cpu(MIX, FULL[2], max) / cpu(MIX, FULL[0], min)
        checks["full_mix"] = decision(
            upper <= Fraction(2, 5),
            method="measured-concurrent-mix",
            upperVsCoalesced=upper,
            upperVsSlim=slim,
        )
    else:
        # Projection is explicit, never an automatic Amdahl extrapolation. Residual
        # costs are measured on Go+UDS too, and combined-load overhead is additional.
        projection = receipt(
            root,
            review["projection"],
            {
                "kind": "bounded-full-mix-projection",
                "workload": lanes,
                "fixturesSha256": fixtures,
                "refs": refs,
                "profile": plan["profile"],
                "representativeUnderCombinedLoad": True,
                "residualPathMeasured": True,
                "denominatorLowerBoundValidated": True,
            },
        )
        artifact(root, projection["combinedLoadEvidence"])
        overhead = integer(
            projection["extraCpuUsPerMixRequestUpper"],
            "missing bounded mixed-load overhead",
        )
        total = sum(lane["mixCount"] for lane in lanes.values())
        candidate_upper = sum(
            lane["mixCount"] * cpu(k, FULL[2], max) for k, lane in lanes.items()
        )
        candidate_upper += total * overhead
        baseline_lower = sum(
            lane["mixCount"] * cpu(k, FULL[1], min) for k, lane in lanes.items()
        )
        slim_lower = sum(
            lane["mixCount"] * cpu(k, FULL[0], min) for k, lane in lanes.items()
        )
        upper = candidate_upper / baseline_lower
        checks["full_mix"] = decision(
            upper <= Fraction(2, 5),
            method="reviewed-conservative-projection",
            upperVsCoalesced=upper,
            upperVsSlim=candidate_upper / slim_lower,
        )
    return checks


def overall_status(errors, checks):
    statuses = {item["status"] for item in checks.values()}
    if errors or not statuses or "INDETERMINATE" in statuses:
        return "INDETERMINATE"
    return "FAIL" if "FAIL" in statuses else "PASS"


def evaluate(path, evidence, plan, cases, rounds, seed):
    runs = {}
    errors = []
    expected = set()
    hierarchy = None
    for job in jobs(plan, cases, rounds, seed, sha_file(path)):
        run_dir = evidence_path(evidence, job)
        expected.add(run_dir.name)
        try:
            require(
                run_dir.resolve().parent == evidence and not run_dir.is_symlink(),
                "nonlocal run directory",
            )
            samples = observation(run_dir, job, cases)
            if hierarchy is None:
                hierarchy = samples["effectiveCgroupHierarchy"]
            require(
                samples["effectiveCgroupHierarchy"] == hierarchy,
                "effective cgroup hierarchy differs across compared jobs",
            )
            runs.setdefault((job["case"], job["variant"]), []).append(
                {"round": job["round"], **samples}
            )
        except (ValueError, KeyError, TypeError, AttributeError, OSError) as error:
            errors.append(f"{run_dir.name}: {error}")
    if evidence.exists() and {p.name for p in evidence.iterdir()} != expected:
        errors.append(
            "evidence directory does not contain exactly the planned job directories"
        )
    metrics = {
        f"{k}/{v}": {"runs": s, "summary": summarize(s)} for (k, v), s in runs.items()
    }
    checks = {}
    if not errors:
        try:
            checks = reduce_gate(plan, cases, runs, path.parent)
        except (ValueError, KeyError, TypeError, AttributeError, OSError) as error:
            errors.append(f"review evidence: {error}")
    status = overall_status(errors, checks)
    return {
        "status": status,
        "action": "ELIGIBLE_FOR_OPERATOR_REVIEW" if status == "PASS" else "STOP",
        "planSha256": sha_file(path),
        "checks": checks,
        "errors": errors,
        "metrics": metrics,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("schedule", "analyze", "run"))
    parser.add_argument("--plan", required=True, type=Path)
    parser.add_argument("--evidence", type=Path)
    parser.add_argument("--execute-approved-local-adapters", action="store_true")
    args = parser.parse_args()
    try:
        path = args.plan.resolve()
        plan_hash = sha_file(path)
        plan, cases, rounds, seed = load_plan(path)
        require(sha_file(path) == plan_hash, "plan changed during validation")
        if args.command == "schedule":
            # Gives offline adapters exact job objects, never a gate result.
            print(
                json.dumps(
                    {
                        "status": "NOT_RUN",
                        "action": "STOP",
                        "jobs": list(jobs(plan, cases, rounds, seed, plan_hash)),
                    },
                    indent=2,
                    allow_nan=False,
                )
            )
            return 2
        require(args.evidence is not None, "--evidence required for run or analyze")
        evidence = args.evidence.resolve()
        if args.command == "run":
            require(
                args.execute_approved_local_adapters,
                "local execution requires explicit opt-in",
            )
            orchestrate(path, evidence, plan, cases, rounds, seed)
        report = evaluate(path, evidence, plan, cases, rounds, seed)
    except (
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        OSError,
        subprocess.SubprocessError,
    ) as error:
        report = {
            "status": "INDETERMINATE",
            "action": "STOP",
            "checks": {},
            "errors": [str(error)],
        }
    print(json.dumps(report, indent=2, allow_nan=False, default=float))
    return {"PASS": 0, "FAIL": 1, "INDETERMINATE": 2}[report["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
