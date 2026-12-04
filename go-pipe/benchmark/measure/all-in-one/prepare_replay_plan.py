#!/usr/bin/env python3
"""Prepare a fresh, self-consistent Gate #72 replay staging root.

Never mutates the source plan root, never copies prior reviewer approvals,
and fixes known configuration defects from 755ac12a before validating with
gate.load_plan(). Emits a separate *.pending-review.json summary outside the
staged tree listing exact SHA-256 bindings for independent reviewer sign-off.
"""

import argparse
import hashlib
import importlib.util
import json
import os
import re
import shutil
import stat
import sys
from pathlib import Path

sys.dont_write_bytecode = True

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_MEASURE_DIR = SCRIPT_DIR.parent
HEX64 = re.compile(r"^[0-9a-f]{64}$")
GIT_REF = re.compile(r"^git:[0-9a-f]{40}$")
REPLAY_MODULES = (
    "gate.py",
    "golden_evidence.py",
    "runtime_evidence.py",
    "adapter/evidence.py",
    "replay/evidence.py",
)
COPY_MEASURE_FILES = (
    "gate.py",
    "golden_evidence.py",
    "runtime_evidence.py",
    "preflight.py",
    "adapter/main.py",
    "adapter/client.py",
    "adapter/evidence.py",
    "replay/main.py",
    "replay/evidence.py",
)
CANONICAL_CLIENT_TRAFFIC = {
    "schemaVersion": 1,
    "arrival": "seeded-fixed-waves-v1",
    "connection": "fresh-http1-loopback",
    "routes": {
        "autoclaw-direct": "/v1/chat/completions",
        "chat-responses": "/v1/responses",
    },
}


def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _descriptor(root, rel_path, data=None):
    target = root / rel_path
    raw = data if data is not None else target.read_bytes()
    return {"file": rel_path, "sha256": _sha_bytes(raw), "bytes": len(raw)}


def _write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(obj, indent=1, ensure_ascii=True) + "\n").encode("utf-8")
    path.write_bytes(raw)
    return raw


def _copy_tree_inputs(src_root, dst_root):
    dst_root.mkdir(parents=True, exist_ok=False)
    for entry in sorted(src_root.iterdir()):
        if entry.name == "approval.json":
            # Never carry forward an approval tied to an older plan SHA.
            continue
        if entry.is_symlink():
            raise ValueError(f"refusing symlink in source root: {entry}")
        target = dst_root / entry.name
        if entry.is_dir():
            shutil.copytree(entry, target, symlinks=False)
        elif entry.is_file():
            shutil.copy2(entry, target)


def _normalize_traffic_profile(plan, stage_root, adjustments):
    desc = plan["profileArtifacts"]["traffic"]
    rel = desc["file"]
    traffic_path = stage_root / rel
    traffic = json.loads(traffic_path.read_text(encoding="utf-8"))
    changed = False
    if traffic.get("client") != CANONICAL_CLIENT_TRAFFIC:
        traffic["client"] = CANONICAL_CLIENT_TRAFFIC
        changed = True
        adjustments.append("added/normalized canonical client object in profile/traffic.json")
    conc = plan["concurrency"]
    if traffic.get("concurrency") != conc:
        traffic["concurrency"] = conc
        changed = True
        adjustments.append(f"synced profile/traffic.json concurrency to {conc}")
    if changed:
        raw = _write_json(traffic_path, traffic)
    else:
        raw = traffic_path.read_bytes()
    new_desc = _descriptor(stage_root, rel, raw)
    plan["profileArtifacts"]["traffic"] = new_desc
    plan["profile"]["trafficSha256"] = new_desc["sha256"]
    return new_desc["sha256"]


def _normalize_workload(plan, stage_root, gate_mod, adjustments):
    manifest_path = stage_root / plan["fixtures"]["file"]
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    cases = {c["id"]: c for c in manifest["cases"]}
    conc = plan["concurrency"]
    min_reqs = max(2, conc)
    workload = plan["workload"]

    if gate_mod.DUPLICATE_DONE_CASE in workload:
        del workload[gate_mod.DUPLICATE_DONE_CASE]
        adjustments.append(f"removed non-timed case {gate_mod.DUPLICATE_DONE_CASE} from workload")

    for cid, lane in list(workload.items()):
        case = cases[cid]
        want_eligible = (
            case["purpose"] == "measure"
            and case["usageSource"] == "reported"
            and case["expectedStatus"] == 200
            and case["route"] in ("autoclaw-direct", "chat-responses")
            and case["upstreamChunks"] > 0
        )
        if lane.get("eligible") is not want_eligible:
            lane["eligible"] = want_eligible
            adjustments.append(f"set workload[{cid}].eligible={want_eligible} (purpose={case['purpose']})")
        if lane["requests"] < min_reqs:
            old = lane["requests"]
            lane["requests"] = min_reqs
            adjustments.append(f"raised workload[{cid}].requests {old}->{min_reqs} to satisfy max(2, concurrency={conc})")


def _stage_measure_modules(measure_dir, stage_root):
    for rel in COPY_MEASURE_FILES:
        src = measure_dir / rel
        if not src.is_file():
            raise FileNotFoundError(f"missing required measure file: {src}")
        dst = stage_root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        if rel in ("preflight.py", "adapter/main.py", "replay/main.py") and os.name == "posix":
            dst.chmod(stat.S_IMODE(dst.stat().st_mode) | 0o755)


def prepare_plan(
    *,
    source_plan_root: Path,
    stage_root: Path,
    worker_bin: Path,
    supervisor_bin: Path,
    measure_dir: Path = DEFAULT_MEASURE_DIR,
    integration_ref: str | None = None,
    pending_review_out: Path | None = None,
):
    src_root = source_plan_root.resolve(strict=True)
    dst_root = stage_root.resolve()
    measure_root = measure_dir.resolve(strict=True)
    worker_src = worker_bin.resolve(strict=True)
    sup_src = supervisor_bin.resolve(strict=True)

    if src_root == dst_root or src_root in dst_root.parents or dst_root in src_root.parents:
        raise ValueError("source_plan_root and stage_root must be disjoint")
    if dst_root.exists():
        raise FileExistsError(f"refusing to overwrite existing stage_root: {dst_root}")
    if integration_ref is not None and not GIT_REF.fullmatch(integration_ref):
        raise ValueError("integration_ref must match git:<40 lowercase hex>")

    out_summary = (
        pending_review_out.resolve()
        if pending_review_out is not None
        else dst_root.parent / f"{dst_root.name}.pending-review.json"
    )
    if out_summary == dst_root or dst_root in out_summary.parents:
        raise ValueError("pending_review_out must be stored outside stage_root")

    gate_mod = _load_module("gate72_prepare_gate", measure_root / "gate.py")

    _copy_tree_inputs(src_root, dst_root)
    _stage_measure_modules(measure_root, dst_root)

    bin_dir = dst_root / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    worker_dst = bin_dir / "gate72-replay-worker"
    sup_dst = bin_dir / "gate72-replay-supervisor-team"
    shutil.copy2(worker_src, worker_dst)
    shutil.copy2(sup_src, sup_dst)
    if os.name == "posix":
        worker_dst.chmod(0o755)
        sup_dst.chmod(0o755)

    plan_path = dst_root / "plan.json"
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    adjustments = []

    traffic_sha = _normalize_traffic_profile(plan, dst_root, adjustments)
    _normalize_workload(plan, dst_root, gate_mod, adjustments)

    replay_driver_desc = _descriptor(dst_root, "replay/main.py")
    full_driver_desc = _descriptor(dst_root, "adapter/main.py")
    for name in ("slim", "gdoa-coalesced", "go-uds"):
        if name in plan.get("adapters", {}):
            plan["adapters"][name]["executable"] = dict(full_driver_desc)

    sup_desc = _descriptor(dst_root, "bin/gate72-replay-supervisor-team")
    worker_desc = _descriptor(dst_root, "bin/gate72-replay-worker")
    module_descs = {mod: _descriptor(dst_root, mod) for mod in REPLAY_MODULES}

    replay_config_shas = {}
    for variant in ("go-pure-replay", "go-uds-replay"):
        plan["adapters"][variant]["executable"] = dict(replay_driver_desc)
        if integration_ref is not None:
            plan["adapters"][variant]["ref"] = integration_ref

        cfg_rel = plan["adapterRuntimeConfigs"][variant]["file"]
        cfg_path = dst_root / cfg_rel
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["ref"] = plan["adapters"][variant]["ref"]
        cfg["supervisor"] = dict(sup_desc)
        cfg["workers"]["go"]["executable"] = dict(worker_desc)
        cfg["modules"] = dict(module_descs)
        cfg_raw = _write_json(cfg_path, cfg)
        cfg_desc = _descriptor(dst_root, cfg_rel, cfg_raw)
        plan["adapterRuntimeConfigs"][variant] = cfg_desc
        plan["adapters"][variant]["args"] = ["--config", cfg_rel]
        replay_config_shas[variant] = {
            "configFile": cfg_rel,
            "configSha256": cfg_desc["sha256"],
            "ref": cfg["ref"],
            "workerBuildReceiptFile": cfg["workers"]["go"]["buildReceipt"]["file"],
        }

    plan_raw = _write_json(plan_path, plan)
    plan_sha = _sha_bytes(plan_raw)

    # Validate staged plan contract strictly using unchanged gate.load_plan().
    gate_mod.load_plan(plan_path)

    summary = {
        "schemaVersion": 1,
        "kind": "gate72-pending-reviewer-signoff-not-approval",
        "stageRoot": str(dst_root),
        "planPath": str(plan_path),
        "planSha256": plan_sha,
        "profileTrafficSha256": traffic_sha,
        "supervisorSha256": sup_desc["sha256"],
        "workerSha256": worker_desc["sha256"],
        "replayVariants": replay_config_shas,
        "automaticAdjustments": adjustments,
        "requiredReviewerActions": [
            f"Sign {v['workerBuildReceiptFile']} with executableSha256={worker_desc['sha256']} and ref={v['ref']}"
            for v in replay_config_shas.values()
        ] + [
            f"Update review receipts if refs/workload/trafficSha256 changed, then sign {plan['localApprovalFile']} binding planSha256={plan_sha} and adapterSandboxReceipts"
        ],
    }
    out_summary.parent.mkdir(parents=True, exist_ok=True)
    out_summary.write_text(json.dumps(summary, indent=2, ensure_ascii=True) + "\n", encoding="utf-8")
    return summary


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-plan-root", required=True, type=Path)
    parser.add_argument("--stage-root", required=True, type=Path)
    parser.add_argument("--worker-bin", required=True, type=Path)
    parser.add_argument("--supervisor-bin", required=True, type=Path)
    parser.add_argument("--measure-dir", type=Path, default=DEFAULT_MEASURE_DIR)
    parser.add_argument("--integration-ref", default=None)
    parser.add_argument("--pending-review-out", type=Path, default=None)
    args = parser.parse_args(argv)
    summary = prepare_plan(
        source_plan_root=args.source_plan_root,
        stage_root=args.stage_root,
        worker_bin=args.worker_bin,
        supervisor_bin=args.supervisor_bin,
        measure_dir=args.measure_dir,
        integration_ref=args.integration_ref,
        pending_review_out=args.pending_review_out,
    )
    print(json.dumps(summary, indent=2, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
