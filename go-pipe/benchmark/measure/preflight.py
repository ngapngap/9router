#!/usr/bin/env python3
"""Inspect staged Gate 72 inputs; never execute them or produce gate evidence."""

import argparse
import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path, PurePosixPath

sys.dont_write_bytecode = True

import gate
from adapter import evidence as kernel
from adapter import main as driver

HERE = Path(__file__).resolve().parent
CONFIG = {"schemaVersion", "variant", "ref", "supervisor", "workers", "cgroup", "modules"}
MODULES = ("gate.py", "golden_evidence.py", "runtime_evidence.py", "client.py", "evidence.py")
APPROVAL_FLAGS = (
    "approvedForLocalExecution", "noProductionOrExternalNetwork", "sandboxEgressDisabled",
)
STUB = b"approved serving and instrumentation backend not implemented"
REPLAY_STUB = b"approved run-local profile and isolation attestor not implemented"
REPLAY_MODULES = ("gate.py", "golden_evidence.py", "runtime_evidence.py", "adapter/evidence.py", "replay/evidence.py")
OFFLINE = ("adapter/main.py", "replay/collect.py", "replay/run-offline.py", "replay/run_offline.py")
REF = re.compile(r"(?:git:[0-9a-f]{40}|sha256:[0-9a-f]{64})")


class Report:
    def __init__(self):
        self.sections = {}

    def section(self, name):
        return self.sections.setdefault(name, {"status": "PASS", "errors": []})

    def check(self, section, key, action, message):
        result = self.section(section)
        try:
            return action()
        except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError, OverflowError):
            # Only fixed diagnostic text: untrusted paths, JSON keys, and input
            # values can be embedded in exceptions raised by the gate validators.
            result["status"] = "FAIL"
            result["errors"].append({"key": key, "message": message})
            return None

    def skip(self, section, reason):
        self.sections[section] = {"status": "SKIPPED", "errors": [], "reason": reason}


def object_json(path):
    obj = gate.read_json(path)
    gate.require(isinstance(obj, dict), "expected object")
    return obj


def approval_for(root, plan, plan_hash):
    approval = object_json(gate.contained(root, plan["localApprovalFile"]))
    gate.require(
        type(approval["schemaVersion"]) is int and approval["schemaVersion"] == 1
        and approval["planSha256"] == plan_hash
        and isinstance(approval["reviewer"], str) and approval["reviewer"].strip()
        and all(approval[key] is True for key in APPROVAL_FLAGS),
        "unbound local approval",
    )
    return approval


def fixture_index(root, plan):
    # Independent of load_plan: a missing adapter must not hide fixture reviews.
    manifest = gate.artifact(root, plan["fixtures"])
    doc = object_json(manifest)
    gate.require(type(doc["schemaVersion"]) is int and doc["schemaVersion"] == 1, "fixture schema")
    cases = {case["id"]: case for case in doc["cases"]}
    gate.require(cases and len(cases) == len(doc["cases"]), "missing or duplicate fixture IDs")
    return cases


def evidence_review(report, root, plan, cases):
    def receipt(key, expected, artifact_key=None):
        reviewed = gate.receipt(root, plan["review"][key], expected)
        if artifact_key is not None:
            gate.artifact(root, reviewed[artifact_key])
        return reviewed

    def refs():
        return {name: plan["adapters"][name]["ref"] for name in gate.ALL}

    def parity_receipt():
        return receipt("parity", {
            "kind": "post-p1-semantic-parity", "refs": refs(),
            "fixturesSha256": plan["fixtures"]["sha256"],
            "requiredCoverageComplete": True, "oraclePostP1Verified": True,
            "applicableByteParityVerified": True, "queueAndProtocolEdgeCasesVerified": True,
        })

    def parity(oracle):
        count, passed, status = gate.verify_parity(
            root, oracle, cases, plan["fixtures"]["sha256"], refs(),
        )
        gate.require(count > 0 and passed == count and status == "pass", "incomplete parity")

    check = report.check
    review = check("parity", "review.parity", parity_receipt,
                   "Missing/mismatched parity receipt, refs, fixture pin, or coverage approval.")
    if review is not None and cases is not None:
        check("parity", "review.parity.goldenEvidence", lambda: parity(review),
              "Pinned Node/Go golden evidence is missing, invalid, or not a full pass.")
    elif review is not None:
        report.skip("parity", "Fixture manifest unavailable for parity verification.")

    check("coalescedBaseline", "review.coalescedBaseline", lambda: receipt(
        "coalescedBaseline", {"kind": "coalesced-baseline",
                             "ref": plan["adapters"]["gdoa-coalesced"]["ref"],
                             "postP1Verified": True, "coalescingVerified": True,
                             "windowUs": plan["profile"]["nodeCoalesceUs"]},
        "coalescingSourceEvidence"), "Missing/mismatched coalesced source evidence or window review.")
    check("mix", "review.mix", lambda: receipt(
        "mix", {"kind": "representative-cpu-mix", "basis": "reviewed-effective-lane-and-request-mix",
                "profile": plan["profile"], "fixturesSha256": plan["fixtures"]["sha256"],
                "workload": plan["workload"], "covers100Percent": True},
        "effectiveLanePopulationEvidence"), "Missing/mismatched review of the full effective workload.")

    def redaction():
        case_id = plan["review"]["authenticCase"]
        case = cases[case_id]
        gate.require(
            plan["workload"][case_id]["eligible"] is True and case["route"] == "autoclaw-direct"
            and case["origin"] == "authorized-redacted" and 2700 <= case["upstreamChunks"] <= 3300
            and case["usageSource"] == "reported"
            and gate.integer(case["outputTokens"], "reported tokens", 1), "ineligible fixture",
        )
        review = receipt("redaction", {
            "kind": "authorized-redacted-autoclaw", "case": case_id, "fixture": case,
            "redactionVerified": True, "reportedUnbufferedTokensVerified": True,
        })
        approval, egress = review["authorizedIntakeEvidence"], review["effectiveEgressEvidence"]
        provenance = case["provenance"]
        intake = object_json(gate.artifact(root, approval))
        gate.artifact(root, egress)
        gate.require(
            type(intake["schemaVersion"]) is int and intake["schemaVersion"] == 1
            and provenance["effectiveEgress"] == intake["effectiveEgress"] == "direct"
            and provenance["approvalSha256"] == approval["sha256"]
            and provenance["egressEvidenceSha256"] == intake["egressEvidenceSha256"] == egress["sha256"]
            and intake["redactionReviewed"] is True and intake["origin"] == "authorized-redacted"
            and re.fullmatch(r"[A-Za-z0-9._-]{1,120}", intake["approvalRef"])
            and intake["approvalRef"] == provenance["approvalRef"] and intake["usageSource"] == "reported"
            and all(all(intake[key][f] == case[key][f] for f in ("sha256", "bytes"))
                    for key in ("upstream", "chunks")), "intake identity mismatch",
        )

    def matrix(route, tier):
        gate.require(any(c["route"] == route and c["purpose"] == "measure"
                         and c["expectedStatus"] == 200 and c["promptBytes"] >= 250000
                         and c["outputTokens"] == tier and c["usageSource"] == "reported"
                         for c in cases.values()), "missing matrix lane")

    def edges():
        gate.require(gate.REQUIRED_EDGE_CASES <= cases.keys()
                     and cases["autoclaw-queue"]["expectedStatus"] == 429
                     and cases["autoclaw-queue"]["purpose"] == "queue"
                     and all(cases[key]["purpose"] == "edge"
                             for key in gate.REQUIRED_EDGE_CASES - {"autoclaw-queue"}), "missing edges")

    if cases is None:
        check("redaction", "review.redaction", lambda: receipt("redaction", {
            "kind": "authorized-redacted-autoclaw", "redactionVerified": True,
            "reportedUnbufferedTokensVerified": True,
        }), "Missing/invalid redaction receipt.")
        if report.section("redaction")["status"] == "PASS":
            report.skip("redaction", "Fixture manifest unavailable for intake binding.")
        report.skip("fixtureCoverage", "Fixture manifest unavailable for matrix checks.")
    else:
        check("redaction", "review.redaction", redaction,
              "Missing/ineligible authentic ~3k-chunk fixture or invalid approved intake/egress binding.")
        for route in ("autoclaw-direct", "chat-responses"):
            for tier in (200, 3000):
                check("fixtureCoverage", f"fixtures.{route}.{tier}", lambda: matrix(route, tier),
                      "Missing 250 KB reported-token golden lane.")
        check("fixtureCoverage", "fixtures.protocolEdges", edges, "Missing required queue/protocol edges.")

    def projection():
        reviewed = receipt("projection", {
            "kind": "bounded-full-mix-projection", "workload": plan["workload"],
            "fixturesSha256": plan["fixtures"]["sha256"], "refs": refs(), "profile": plan["profile"],
            "representativeUnderCombinedLoad": True, "residualPathMeasured": True,
            "denominatorLowerBoundValidated": True,
        }, "combinedLoadEvidence")
        gate.integer(reviewed["extraCpuUsPerMixRequestUpper"], "nonnegative overhead required")

    if plan.get("measureFullMix") is False:
        check("projection", "review.projection", projection, "Missing/invalid reviewed mix projection.")
    else:
        report.skip("projection", "Projection only applies when measureFullMix is false.")


def executable(path):
    if os.name == "posix":
        gate.require(path.stat().st_mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
                     and os.access(path, os.X_OK), "non-executable file")
    return path


def elf(path, supervisor=False):
    executable(path)
    with path.open("rb") as f:
        gate.require(f.read(4) == b"\x7fELF", "native ELF required")
        if supervisor:
            tail = b""
            for block in iter(lambda: f.read(128 * 1024), b""):
                window = tail + block
                gate.require(not any(marker in window for marker in (STUB, REPLAY_STUB)),
                             "known incomplete supervisor")
                tail = window[-(max(len(STUB), len(REPLAY_STUB)) - 1):]
    return path


def adapter_checks(report, root, plan, plan_hash, approval, name):
    check = report.check
    prefix = f"adapters.{name}"
    cfg_key = f"adapterRuntimeConfigs.{name}"

    def pinned_ref():
        gate.require(REF.fullmatch(plan["adapters"][name]["ref"]), "immutable ref required")

    def runner():
        a = plan["adapters"][name]
        path = executable(gate.artifact(root, a["executable"]))
        if name in gate.FULL:
            gate.require(a["executable"]["sha256"] == gate.sha_file(HERE / "adapter/main.py"),
                         "expected this revision's approved driver source")
        else:
            gate.require(path.suffix.lower() not in (".bat", ".cmd")
                         and not any(path.as_posix().endswith("/" + candidate)
                                     or a["executable"]["sha256"] == gate.sha_file(HERE / candidate)
                                     for candidate in OFFLINE if (HERE / candidate).is_file()),
                         "known non-replay adapter")
        return path

    def arguments():
        args = plan["adapters"][name]["args"]
        gate.require(isinstance(args, list)
                     and all(isinstance(arg, str) and "://" not in arg for arg in args), "invalid args")

    check(name, prefix + ".ref", pinned_ref, "Missing immutable Git or image ref.")
    check(name, prefix + ".args", arguments, "Missing or invalid adapter argument list.")
    path = check(name, prefix + ".executable", runner, "Missing/non-executable adapter, hash mismatch, or wrong driver type.")
    replay = name in gate.REPLAY
    if replay:
        local = HERE / "replay/main.py"
        if path is None or not local.is_file() or plan["adapters"][name]["executable"]["sha256"] != gate.sha_file(local):
            return None  # Other replay drivers have their own reviewed runtime contract.
    roles = {"go"} if replay else driver.ROLES[name]
    modules = REPLAY_MODULES if replay else MODULES

    def config():
        descriptor = plan["adapterRuntimeConfigs"][name]
        cfg = object_json(gate.artifact(root, descriptor))
        driver.require_fields(cfg, CONFIG, "runtime config keys")
        return cfg

    cfg = check(name, cfg_key, config, "Missing/hash-mismatched runtime config or wrong config keys.")
    if cfg is not None:
        def binding():
            a = plan["adapters"][name]
            gate.require(type(cfg["schemaVersion"]) is int and cfg["schemaVersion"] == 1
                         and cfg["variant"] == name and cfg["ref"] == a["ref"], "unbound runtime config")
            gate.require(a["args"] == ["--config", plan["adapterRuntimeConfigs"][name]["file"]],
                         "unbound driver argv")
        check(name, cfg_key + ".binding", binding, "Runtime schema, variant/ref, or exact --config argv mismatch.")
        check(name, cfg_key + ".supervisor", lambda: elf(gate.artifact(root, cfg["supervisor"]), True),
              "Missing/invalid executable ELF supervisor, or known incomplete supervisor build.")
        check(name, cfg_key + ".workers", lambda: driver.require_fields(cfg["workers"], roles, "roles"),
              "Expected exact reviewed Node/Go worker roles.")
        for role in sorted(roles):
            key = cfg_key + ".workers." + role
            def worker():
                entry = cfg["workers"][role]
                driver.require_fields(entry, {"executable", "buildReceipt"}, "worker schema")
                return entry
            entry = check(name, key, worker, "Missing worker or incomplete executable/buildReceipt pins.")
            if entry is None:
                continue
            check(name, key + ".executable", lambda: elf(gate.artifact(root, entry["executable"])),
                  "Missing/hash-mismatched or non-executable native ELF worker.")
            check(name, key + ".buildReceipt", lambda: gate.receipt(root, entry["buildReceipt"], {
                "kind": "reviewed-local-adapter-build", "variant": name, "ref": cfg["ref"],
                "role": role, "executableSha256": entry["executable"]["sha256"],
                "buildAndEntrypointVerified": True,
            }), "Missing/mismatched independently reviewed worker build and entrypoint receipt.")
        check(name, cfg_key + ".modules", lambda: driver.require_fields(cfg["modules"], modules, "modules"),
              "Expected exactly five companion source pins.")
        if path is not None:
            for module in modules:
                def companion():
                    rel = "adapter/" + module if not replay and module in ("client.py", "evidence.py") else module
                    staged = gate.artifact(root, cfg["modules"][module])
                    gate.require(staged == path.parent.parent / rel and gate.sha_file(HERE / rel)
                                 == cfg["modules"][module]["sha256"], "companion path or revision mismatch")
                check(name, cfg_key + ".modules." + module, companion,
                      "Missing, hash-mismatched, or not the expected driver-relative companion source.")
    if approval is not None:
        check(name, f"localApprovalFile.adapterSandboxReceipts.{name}", lambda: gate.receipt(
            root, approval["adapterSandboxReceipts"][name], {
                "kind": "reviewed-local-adapter-sandbox", "planSha256": plan_hash,
                "configSha256": plan["adapterRuntimeConfigs"][name]["sha256"],
                "variant": name, **driver.SAFETY,
            }), "Missing/mismatched exact-plan and config-bound independent sandbox review.")
    return cfg


def cgroup_leaf(value, profile):
    root = kernel._CGROUP
    path = Path(value)
    gate.require(path.is_absolute() and str(path) == value and root in path.parents
                 and path.resolve(strict=True) == path and path.is_dir(), "invalid leaf")
    gate.require(not any(p.is_dir() for p in path.iterdir()), "leaf has child cgroups")
    gate.require(not (path / "cgroup.procs").read_bytes().strip()
                 and kernel._counters((path / "cgroup.events").read_bytes())["populated"] == 0,
                 "leaf is occupied")
    usage = kernel._counters((path / "cpu.stat").read_bytes())
    gate.require({"usage_usec", "user_usec", "system_usec"} <= usage.keys(), "CPU counters missing")
    member = PurePosixPath(kernel._membership(os.getpid())[0])
    leaf = PurePosixPath("/", *path.relative_to(root).parts)
    gate.require(member != leaf and leaf not in member.parents, "caller inside leaf")
    hierarchy = [root, *reversed([p for p in path.parents if root in p.parents]), path]
    rows = [{field: (directory / filename).read_bytes()
             for field, filename in kernel._CONTROLS.items() if directory != root or field == "cpuset"}
            for directory in hierarchy]
    kernel._hierarchy_limits(rows, profile)


def inspect(path, check_cgroup=False):
    report = Report()
    check = report.check
    result = {"schemaVersion": 1, "kind": "read-only-gate72-admission-preflight-not-gate-evidence",
              "sections": report.sections}

    def read_plan():
        resolved = path.resolve(strict=True)
        gate.require(resolved.is_file(), "plan must be a regular file")
        raw = resolved.read_bytes()
        result.update(planPath=str(resolved), planSha256=hashlib.sha256(raw).hexdigest())
        plan = gate.decode_json(raw.decode("utf-8"))
        gate.require(isinstance(plan, dict), "plan object required")
        return resolved, plan

    parsed = check("plan", "plan", read_plan, "Plan missing, unreadable, or invalid JSON object.")
    if parsed is not None:
        path, plan = parsed
        root, plan_hash = path.parent, result["planSha256"]
        valid = check("plan", "plan.contract", lambda: gate.load_plan(path),
                      "Gate plan contract failed (schema, schedule, profile, fixtures/workload, or adapter pins).")
        if valid is not None:
            def schedule():
                for _ in gate.jobs(*valid, plan_hash):
                    pass
            check("plan", "plan.schedule", schedule, "Could not derive the deterministic job schedule.")
        else:
            def profile_artifact(key):
                desc = plan["profileArtifacts"][key]
                gate.require(plan["profile"][f"{key}Sha256"] == desc["sha256"], "unbound profile")
                gate.artifact(root, desc)
            for key in ("traffic", "logging", "db", "policy", "host"):
                check("profileArtifacts", f"profileArtifacts.{key}", lambda: profile_artifact(key),
                      "Missing/hash-mismatched profile artifact or inconsistent profile pin.")
        cases = valid[1] if valid is not None else check(
            "fixtures", "fixtures", lambda: fixture_index(root, plan), "Missing or invalid pinned fixture manifest.")
        approval = check("localApproval", "localApprovalFile", lambda: approval_for(root, plan, plan_hash),
                         "Missing or invalid independent approval for the exact plan and local isolation.")
        evidence_review(report, root, plan, cases)
        configs = {name: adapter_checks(report, root, plan, plan_hash, approval, name) for name in gate.ALL}
        if check_cgroup:
            def mount():
                gate.require(sys.platform == "linux", "Linux required")
                return kernel._visible_cgroup_mount()
            visible = check("linuxCgroup", "linuxCgroup.mount", mount,
                            "Linux with the full visible cgroup-v2 hierarchy is required.")
            if visible is not None:
                for name, cfg in configs.items():
                    if cfg is not None:
                        check("linuxCgroup", f"adapterRuntimeConfigs.{name}.cgroup",
                              lambda: cgroup_leaf(cfg["cgroup"], plan["profile"]),
                              "Leaf invalid/occupied, has descendants, contains caller, lacks counters, or controls differ.")
                if not any(cfg is not None for cfg in configs.values()):
                    report.skip("linuxCgroup", "No readable runtime config exposes a leaf to inspect.")
        else:
            report.skip("linuxCgroup", "Optional Linux cgroup checks not requested.")

        def stable():
            gate.require(gate.sha_file(path) == plan_hash, "plan changed")
        check("plan", "plan.sha256", stable, "Plan changed or became unreadable during inspection.")
    else:
        report.skip("dependentChecks", "A readable JSON plan is required for dependent checks.")

    failed = any(s["status"] == "FAIL" for s in report.sections.values())
    result.update(status="BLOCKED" if failed else "ADMISSION_READY_FOR_REVIEWED_RUN",
                  decision="STOP" if failed else "ELIGIBLE_FOR_REVIEWED_GATE_RUN")
    return result, 2 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", required=True, type=Path)
    parser.add_argument("--check-linux-cgroup", action="store_true")
    args = parser.parse_args(argv)
    report, code = inspect(args.plan, args.check_linux_cgroup)
    print(json.dumps(report, indent=2, ensure_ascii=True))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
