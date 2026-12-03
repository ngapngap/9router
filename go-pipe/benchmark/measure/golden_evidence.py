"""Machine-readable results required in addition to operator attestation."""

import re

ORACLE_REF = "15e4e8d74f571d433b42c2b8ce4c128e43235f31"
ORACLE_SCOPE = "in-memory post-P1 Node stream oracle; not quota, DB, policy, HTTP, or timed benchmark evidence"
ORACLE_CLOCK = 1796200000000
GO_PACKAGE = "nine-router/go-pipe/benchmark"
GO_TEST = "TestCapturedNodeGoldenParity"
DUPLICATE_DONE_CASE = "autoclaw-duplicate-done-edge"
P1_POLICY = {
    "tests/unit/autoclaw-queue-refusal.test.js": (
        "turns a 200 queue stream into a 429 rate limit",
        "replays the outstanding first read exactly once when it resolves just after the deadline",
        "inspects only 16 KiB, replaying a UTF-8 code point across the cap and every suffix byte",
        "replays the prefix and surfaces a peek read failure instead of successful EOF",
    ),
    "tests/unit/autoclaw-attempt-refresh.test.js": (
        "refreshes B's 401 exactly once even when concurrent account A is queued",
        "does not refresh a pay-view 403 on the current attempt",
    ),
    "tests/unit/stream-raw-accounting-53.test.js": (
        "reports provider counts, bills raw cache-inclusive counts, and buffers only the finish frame",
        "stores and bills a labelled raw estimate while the wire carries its own buffered copy",
        "uses a late reported trailer rather than folding it into an earlier wire estimate",
    ),
    "tests/unit/passthrough-single-done.test.js": (
        "drops a duplicate [DONE] in the same upstream chunk",
        "drops a duplicate [DONE] split across upstream chunks",
        "keeps trailing usage and other frames in order after duplicate [DONE]",
        "drops a duplicate [DONE] left in the EOF buffer",
        "emits the sentinel itself when upstream never sent one",
    ),
}


def done_lines(path):
    return [
        line
        for line in path.read_bytes().splitlines(keepends=True)
        if line.startswith(b"data:") and line[5:].strip() == b"[DONE]"
    ]


def verify_done_output(path, require):
    wire = path.read_bytes()
    require(
        done_lines(path) == [b"data: [DONE]\n"]
        and re.search(rb"(?:^|\n)data: \[DONE\]\n\n", wire),
        "duplicate-DONE witness must exactly preserve one Node output sentinel",
    )


def verify_node(root, review, cases, fixture_hash, artifact, read_json, require):
    golden_path = artifact(root, review["goldenReport"])
    report = read_json(golden_path)
    require(
        type(report["schemaVersion"]) is int
        and report["schemaVersion"] == 1
        and report["sourceRef"] == ORACLE_REF
        and report["scope"] == ORACLE_SCOPE
        and report["fixtureManifestSha256"] == fixture_hash
        and report["captureClockMs"] == ORACLE_CLOCK
        and re.fullmatch(
            r"v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][\w.+-]+)?", report["nodeVersion"]
        ),
        "Node oracle schema, source pin, fixture hash, runtime, clock, or scope mismatch",
    )
    receipt_desc = review["oracleRegressionEvidence"]
    receipt_path = artifact(root, receipt_desc)
    receipt = read_json(receipt_path)
    require(
        type(receipt["schemaVersion"]) is int
        and receipt["schemaVersion"] == 1
        and receipt["sourceRef"] == ORACLE_REF
        and type(receipt["exitCode"]) is int
        and receipt["exitCode"] == 0
        and re.fullmatch(r"[A-Za-z0-9._-]{1,120}", receipt["approvalRef"]),
        "invalid P1 regression receipt",
    )
    vitest = receipt["vitestReport"]
    require(
        report["regressions"]
        == {
            "approvalRef": receipt["approvalRef"],
            "receiptSha256": receipt_desc["sha256"],
            "vitestReportSha256": vitest["sha256"],
        },
        "Node capture is not tied to the exact P1 regression evidence",
    )
    results = read_json(artifact(receipt_path.parent, vitest))
    require(
        results["success"] is True
        and type(results["numFailedTests"]) is int
        and type(results["numFailedTestSuites"]) is int
        and results["numFailedTests"] == 0
        and results["numFailedTestSuites"] == 0,
        "P1 Vitest report failed",
    )
    for path, titles in P1_POLICY.items():
        matches = [
            row
            for row in results["testResults"]
            if row["name"].replace("\\", "/").endswith(f"/{path}")
            or row["name"].replace("\\", "/") == path
        ]
        require(
            len(matches) == 1 and matches[0]["status"] == "passed",
            f"missing/failed P1 suite: {path}",
        )
        for title in titles:
            assertions = [
                row for row in matches[0]["assertionResults"] if row["title"] == title
            ]
            require(
                len(assertions) == 1 and assertions[0]["status"] == "passed",
                f"missing, failed or skipped P1 assertion: {title}",
            )
    checked = set()
    for row in report["cases"]:
        case_id = row["caseId"]
        require(
            case_id not in checked and case_id in cases,
            "duplicate or unknown Node golden case",
        )
        checked.add(case_id)
        case = cases[case_id]
        require(
            type(row["status"]) is int and row["status"] == case["expectedStatus"],
            f"wrong Node golden status: {case_id}",
        )
        content_type = (
            "text/event-stream" if row["status"] == 200 else "application/json"
        )
        require(
            row["contentType"].partition(";")[0].strip().lower() == content_type,
            f"wrong Node golden content type: {case_id}",
        )
        require(
            isinstance(row["truncations"], list)
            and all(type(x) is bool for x in row["truncations"]),
            "invalid Node truncation observations",
        )
        usage = row["rawUsage"]
        if case["usageSource"] == "reported":
            require(
                type(usage["completion_tokens"]) is int
                and usage["completion_tokens"] > 0
                and usage["completion_tokens"] == case["outputTokens"],
                "Node raw output usage mismatch",
            )
        elif row["status"] == 429:
            require(usage is None, "queue refusal must not have billed usage")
        wire = row["wire"]
        require(
            type(wire["bytes"]) is int and wire["bytes"] > 0,
            "missing Node golden wire bytes",
        )
        require(
            "comparison" not in row and "comparison" not in case,
            "historical comparison overrides are not eligible for fresh oracle evidence",
        )
        wire_path = artifact(golden_path.parent, wire)
        if case_id == DUPLICATE_DONE_CASE:
            verify_done_output(wire_path, require)
    require(checked == set(cases), "incomplete Node golden matrix")
    return checked


def verify_go(path, names, binding, read_line, require):
    expected = {GO_TEST, *(f"{GO_TEST}/{name}" for name in names)}
    state = {}
    package_state = None
    binding_count = 0
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            event = read_line(line)
            require(
                event["Package"] == GO_PACKAGE,
                "unexpected package in dedicated Go golden run",
            )
            name, action = event.get("Test"), event["Action"]
            require(name is None or name in expected, "unexpected Go test/result")
            require(
                action in {"start", "run", "output", "pass", "fail", "skip"},
                "unknown Go golden event",
            )
            if action == "start":
                require(
                    name is None and package_state is None, "duplicate Go package start"
                )
                package_state = "started"
            else:
                require(
                    package_state == "started", "Go golden event outside package run"
                )
                if action == "run":
                    parent_ready = name == GO_TEST or state.get(GO_TEST) == "run"
                    require(
                        name is not None and name not in state and parent_ready,
                        "out-of-order Go test start",
                    )
                    state[name] = "run"
                elif action in {"pass", "fail", "skip"}:
                    require(action != "skip", "Go golden suite or case skipped")
                    if name is None:
                        require(
                            set(state) == expected
                            and all(v in {"pass", "fail"} for v in state.values())
                            and (action == "pass")
                            == all(v == "pass" for v in state.values()),
                            "missing or inconsistent Go package result",
                        )
                        package_state = action
                    else:
                        require(
                            state.get(name) == "run",
                            "duplicate or missing Go test start/result",
                        )
                        state[name] = action
                elif action == "output":
                    text = event["Output"].strip()
                    if "PIPE_GOLDEN_BIND" in text:
                        require(
                            name == GO_TEST
                            and state.get(name) == "run"
                            and re.fullmatch(
                                rf"golden_test\.go:[0-9]+: {re.escape(binding)}", text
                            ),
                            "Go golden output has wrong machine evidence binding",
                        )
                        binding_count += 1
    require(
        binding_count == 1 and package_state in {"pass", "fail"},
        "incomplete or unbound Go golden run",
    )
    return sum(state[f"{GO_TEST}/{name}"] == "pass" for name in names), package_state
