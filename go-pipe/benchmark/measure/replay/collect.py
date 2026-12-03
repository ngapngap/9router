"""Bind replay worker facts to a scheduled #72 job, offline; no execution or approval."""

import argparse
import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from gate import decode_json, jobs
from golden_evidence import ORACLE_CLOCK, ORACLE_REF, ORACLE_SCOPE

MAX_JSON = 4 << 20
MAX_UPSTREAM = 16 << 20
MAX_REPORTS = 2048
MAX_TOTAL = 128 << 20
MAX_CALLS = 4 * 65536
KINDS = {"go-pure-replay": ("pure", "in-process"), "go-uds-replay": ("uds", "af-unix")}
REPLAY_KIND = "verified-local-replay-worker-not-gate-observation"
PIN = re.compile(r"[a-f0-9]{64}")
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,119}")
ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,119}")


def need(ok, why):
    if not ok:
        raise ValueError(why)


def integer(n, lo=0, hi=2**53 - 1):
    return type(n) is int and lo <= n <= hi


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pin(value):
    return isinstance(value, str) and PIN.fullmatch(value)


def local(path):
    need(
        not str(path).replace("\\", "/").startswith("//") and "://" not in str(path),
        "require local file",
    )
    path = path.absolute()
    need(
        not str(path.parent.resolve(strict=True)).replace("\\", "/").startswith("//"),
        "require local parent directory",
    )
    return path


def read(path, limit=MAX_JSON):
    path = local(path)
    st = path.lstat()
    need(
        stat.S_ISREG(st.st_mode) and 0 < st.st_size <= limit,
        "nonregular or oversized local evidence",
    )
    with path.open("rb") as stream:
        actual = os.fstat(stream.fileno())
        need(os.path.samestat(st, actual), "local evidence file identity changed")
        data = stream.read(st.st_size + 1)
    need(len(data) == st.st_size, "local evidence size changed")
    return data


def parse(data):
    doc = decode_json(data.decode("utf-8"))
    need(type(doc) is dict, "expected a JSON object")
    return doc


def descriptor(root, desc, maximum=MAX_JSON):
    parts = desc["file"].split("/")
    need(
        0 < len(parts) <= 12
        and all(NAME.fullmatch(p) and not p.endswith(".") for p in parts),
        "artifact path not contained",
    )
    for p in parts[:-1]:
        root = root / p
        need(
            stat.S_ISDIR(root.lstat().st_mode),
            "artifact parent must be a directory, not a link",
        )
    path = root / parts[-1]
    data = read(path, maximum)
    need(
        pin(desc["sha256"])
        and digest(data) == desc["sha256"]
        and (
            "bytes" not in desc
            or (integer(desc["bytes"], 1, maximum) and desc["bytes"] == len(data))
        ),
        "artifact hash or size mismatch",
    )
    return path, data


def source(plan_path, job_path):
    plan_b, job_b = read(plan_path), read(job_path)
    plan, job = parse(plan_b), parse(job_b)
    plan_hash, job_hash = digest(plan_b), digest(job_b)
    need(
        integer(plan["schemaVersion"], 1, 1)
        and plan["environment"] == "isolated-local-replay",
        "plan is not local replay v1",
    )
    need(
        integer(job["schemaVersion"], 1, 1)
        and job["planSha256"] == plan_hash
        and job["scope"] == "response-replay"
        and job["variant"] in KINDS,
        "job is not bound to this replay plan",
    )
    root = plan_path.absolute().parent
    manifest_path, manifest_b = descriptor(root, plan["fixtures"])
    manifest = parse(manifest_b)
    rows = manifest["cases"]
    need(
        integer(manifest["schemaVersion"], 1, 1)
        and type(rows) is list
        and 0 < len(rows) <= 1024,
        "invalid fixture manifest",
    )
    cases = {row["id"]: row for row in rows}
    need(
        len(cases) == len(rows) and all(ID.fullmatch(key) for key in cases),
        "invalid case identity",
    )
    lane = job["case"]
    need(
        lane in cases
        and set(job["counts"]) == {lane}
        and integer(job["counts"][lane], 1, MAX_REPORTS),
        "invalid replay request count",
    )
    workload = plan["workload"]
    need(
        type(workload) is dict
        and 0 < len(workload) <= 1024
        and set(workload) <= set(cases)
        and workload[lane]["eligible"] is True,
        "invalid replay workload binding",
    )
    need(
        integer(plan["rounds"], 3, 100)
        and integer(plan["seed"])
        and integer(job["round"], 0, plan["rounds"] - 1)
        and type(plan["measureFullMix"]) is bool
        and integer(plan["concurrency"], 1, job["counts"][lane])
        and integer(plan["warmupRequests"], 1, 100000),
        "invalid job scheduling bounds",
    )
    # Generate just this round's matching row; deterministic block ordering and
    # seed are governed by canonical gate.py, not inferred from worker facts.
    checked = next(
        (
            row
            for row in jobs(plan, cases, job["round"] + 1, plan["seed"], plan_hash)
            if row["round"] == job["round"]
            and row["case"] == lane
            and row["variant"] == job["variant"]
        ),
        None,
    )
    need(
        checked is not None
        and json.dumps(checked, sort_keys=True) == json.dumps(job, sort_keys=True),
        "job differs from scheduled gate job",
    )
    need(
        pin(job["adapterSha256"]) and integer(job["profile"]["goCoalesceUs"], 1, 3000),
        "invalid worker or profile binding",
    )
    descriptor(root, plan["adapters"][job["variant"]]["executable"], 64 << 20)
    case = cases[lane]
    need(
        case["route"] in ("autoclaw-direct", "chat-responses")
        and integer(case["expectedStatus"], 200, 200)
        and case["usageSource"] == "reported"
        and integer(case["outputTokens"], 1),
        "bridge admits only gate-eligible reported replay streams",
    )
    _, upstream = descriptor(manifest_path.parent, case["upstream"], MAX_UPSTREAM)
    _, chunk_data = descriptor(manifest_path.parent, case["chunks"])
    sizes = decode_json(chunk_data.decode("utf-8"))
    need(
        type(sizes) is list
        and integer(case["upstreamChunks"], 1, 65536)
        and len(sizes) == case["upstreamChunks"]
        and all(integer(n, 1, MAX_UPSTREAM) for n in sizes)
        and sum(sizes) == len(upstream),
        "invalid fixture segmentation",
    )
    descriptor(manifest_path.parent, case["request"])
    _, parity = descriptor(root, plan["review"]["parity"])
    golden_path, golden = descriptor(root, parse(parity)["goldenReport"])
    golden_doc = parse(golden)
    need(
        integer(golden_doc["schemaVersion"], 1, 1)
        and golden_doc["sourceRef"] == ORACLE_REF
        and golden_doc["scope"] == ORACLE_SCOPE
        and golden_doc["captureClockMs"] == ORACLE_CLOCK
        and golden_doc["fixtureManifestSha256"] == digest(manifest_b),
        "golden fixture binding mismatch",
    )
    matches = [item for item in golden_doc["cases"] if item["caseId"] == lane]
    need(len(matches) == 1, "missing or duplicate golden case")
    golden_row = matches[0]
    need(
        integer(golden_row["status"], 200, 200)
        and "comparison" not in golden_row
        and "comparison" not in case
        and type(golden_row["truncations"]) is list
        and len(golden_row["truncations"]) == 1
        and type(golden_row["truncations"][0]) is bool,
        "unexpected golden outcome",
    )
    need(
        type(golden_row["rawUsage"]) is dict
        and integer(golden_row["rawUsage"]["completion_tokens"], 1)
        and golden_row["rawUsage"]["completion_tokens"] == case["outputTokens"],
        "unexpected golden raw usage",
    )
    descriptor(golden_path.parent, golden_row["wire"], MAX_UPSTREAM)
    return (
        job,
        job_hash,
        case,
        sizes,
        len(upstream),
        digest(manifest_b),
        digest(golden),
        golden_row,
    )


def calls(trace, sizes, expected_bytes, expected_sha):
    parts = trace["callSizes"]
    need(
        type(parts) is list
        and len(sizes) <= len(parts) <= MAX_CALLS
        and type(trace["eof"]) is bool
        and integer(trace["bytes"], 1)
        and trace["bytes"] == expected_bytes
        and trace["sha256"] == expected_sha
        and integer(trace["completeSegments"], 1)
        and trace["completeSegments"] == len(sizes),
        "observed transfer bytes or segment count mismatch",
    )
    index, remaining = 0, sizes[0]
    for n in parts:
        need(integer(n, 1, remaining), "observed transfer crosses segment boundary")
        remaining -= n
        if remaining == 0:
            index += 1
            remaining = sizes[index] if index < len(sizes) else 0
    need(index == len(sizes), "observed transfer does not complete all segments")


def collect(plan_path, job_path, index_path):
    job, job_hash, case, sizes, input_bytes, manifest_sha, golden_sha, golden_row = (
        source(plan_path, job_path)
    )
    mode, transport = KINDS[job["variant"]]
    index = parse(read(index_path))
    listed = index["reports"]
    need(
        integer(index["schemaVersion"], 1, 1)
        and index["jobSha256"] == job_hash
        and type(listed) is list
        and len(listed) == job["counts"][case["id"]],
        "wrong measured worker report count or job",
    )
    samples, ipc, unique = [], [], set()
    used = 0
    for item in listed:
        need(
            integer(item["bytes"], 1, MAX_JSON) and used + item["bytes"] <= MAX_TOTAL,
            "worker reports exceed local collection bound",
        )
        _, raw = descriptor(index_path.absolute().parent, item)
        used += len(raw)
        need(item["sha256"] not in unique, "duplicated worker report")
        unique.add(item["sha256"])
        row = parse(raw)
        need(
            integer(row["schemaVersion"], 1, 1)
            and row["kind"] == REPLAY_KIND
            and row["jobSha256"] == job_hash
            and row["workerExecutableSha256"] == job["adapterSha256"]
            and row["case"] == case["id"]
            and row["mode"] == mode
            and row["transport"] == transport
            and integer(row["coalesceUs"], 1, 3000)
            and row["coalesceUs"] == job["profile"]["goCoalesceUs"],
            "worker scope/build/profile/job binding mismatch",
        )
        need(
            row["fixtureManifestSha256"] == manifest_sha
            and row["goldenReportSha256"] == golden_sha
            and row["goldenWireSha256"] == golden_row["wire"]["sha256"]
            and all(
                row[f"{part}Sha256"] == job["fixtureHashes"][case["id"]][part]
                for part in ("request", "upstream", "chunks")
            ),
            "worker fixture/oracle binding mismatch",
        )
        calls(row["pipelineReads"], sizes, input_bytes, case["upstream"]["sha256"])
        s, stats = row["sample"], row["stats"]
        need(
            stats["terminal"] in ("eof", "done", "truncated")
            and stats.get("queue") is None
            and stats["truncated"] is golden_row["truncations"][0]
            and json.dumps(stats["rawUsage"], sort_keys=True)
            == json.dumps(golden_row["rawUsage"], sort_keys=True),
            "worker terminal, truncation or raw usage differs from golden",
        )
        need(
            isinstance(s["id"], str)
            and ID.fullmatch(s["id"])
            and s["id"] not in unique,
            "missing or duplicate request ID",
        )
        unique.add(s["id"])
        need(
            s["case"] == case["id"]
            and s["success"] is True
            and s["semanticMatch"] is True
            and s["usageSource"] == stats["usageSource"] == case["usageSource"]
            and integer(s["status"], 200, 200)
            and integer(s["outputTokens"], 1)
            and s["outputTokens"] == case["outputTokens"]
            and integer(stats["rawUsage"]["completion_tokens"], 1)
            and stats["rawUsage"]["completion_tokens"] == s["outputTokens"]
            and integer(s["upstreamChunks"], 1)
            and s["upstreamChunks"] == len(sizes)
            and integer(s["e2eUs"], 1)
            and integer(s["ttftUs"], 1, s["e2eUs"])
            and pin(row["actualSseSha256"])
            and integer(row["actualSseBytes"], 1, MAX_UPSTREAM),
            "replay sample usage, segmentation, latency, or provenance mismatch",
        )
        samples.append(
            {
                k: s[k]
                for k in (
                    "id",
                    "case",
                    "success",
                    "semanticMatch",
                    "status",
                    "usageSource",
                    "outputTokens",
                    "upstreamChunks",
                    "e2eUs",
                    "ttftUs",
                )
            }
        )
        if mode == "uds":
            calls(
                row["socketIngressWrites"],
                sizes,
                input_bytes,
                case["upstream"]["sha256"],
            )
            reads = row["socketClientReadSizes"]
            need(
                type(reads) is list
                and 0 < len(reads) <= MAX_CALLS
                and all(integer(n, 1, MAX_UPSTREAM) for n in reads)
                and sum(reads) == row["actualSseBytes"],
                "missing or oversized AF_UNIX client reads",
            )
            ipc.append(
                {
                    "id": s["id"],
                    "reportSha256": item["sha256"],
                    "pipelineReads": row["pipelineReads"],
                    "socketIngressWrites": row["socketIngressWrites"],
                    "socketClientReadSizes": reads,
                    "actualSseSha256": row["actualSseSha256"],
                }
            )
        else:
            need(
                "socketIngressWrites" not in row and "socketClientReadSizes" not in row,
                "pure replay must not claim IPC",
            )
    return {
        "schemaVersion": 1,
        "kind": "unreviewed-replay-components-not-gate-observation",
        "job": job,
        "clientSamples": {"schemaVersion": 1, "requests": samples},
        "ipcTrace": {
            "schemaVersion": 1,
            "transport": transport,
            "jobSha256": job_hash,
            "requests": ipc,
        }
        if ipc
        else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("plan", "job", "index", "output"):
        parser.add_argument(f"--{name}", required=True, type=Path)
    args = parser.parse_args()
    try:
        out = local(args.output)
        need(
            NAME.fullmatch(out.name)
            and out.name.endswith(".json")
            and out.name.lower() != "observation.json",
            "must use a new non-observation JSON path",
        )
        data = (
            json.dumps(
                collect(args.plan, args.job, args.index),
                ensure_ascii=True,
                allow_nan=False,
                separators=(",", ":"),
            )
            + "\n"
        )
        need(len(data) <= MAX_TOTAL, "replay components exceed local size limit")
        fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="ascii") as stream:
                stream.write(data)
        except OSError:
            out.unlink(missing_ok=True)
            raise
    except (
        KeyError,
        TypeError,
        ValueError,
        OSError,
        RecursionError,
        OverflowError,
    ) as exc:
        print(f"replay components refused: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
