# #70 — GĐ1 fixtures and post-P1 Node oracle

**Prepared only.** No fixture generation, benchmark, Node capture, or gate verification has been run for this change. The tracked files contain synthetic source material and tools, not production samples, runner outputs, or measured CPU shares. See issue #70 and Spec v3 AD-1/2/5 and GĐ1; Plan v3 §0a.3 and §GĐ1.

## Generate a private fixture bundle later

From the tools checkout, with Node >=22.13, when execution is approved:

```sh
node go-pipe/benchmark/fixtures/generate.mjs ABS_NEW_FIXTURE_DIR [ABS_APPROVED_REDACTED_DIR]
```

All inputs and outputs must be trusted local paths in disposable, access-restricted directories outside the checkout. The output directory must not already exist. Retain the generated manifest's SHA-256 printed on stdout; it binds exact request JSON, upstream SSE bytes, and replay chunk-length JSON. Content is UTF-8; the four main synthetic cases use **250,000 bytes of user prompt**, not 250,000 bytes of JSON envelope. `autoclaw-direct-{200,3000}` uses same-format Chat with finish usage; `chat-to-responses-{200,3000}` uses Chat SSE with a usage-only trailer and a Responses client request. Long tiers contain 3,000 content frames plus heartbeat, role and terminal frames. Counts are explicitly mock upstream `completion_tokens`, not tokenization of fixed synthetic text. Auxiliary cases cover split queue refusal, UTF-8 fragmentation, thinking and function/custom tool streaming, missing usage and duplicate DONE, and clean EOF without a finish reason. Clean EOF is not a simulated transport read error; deadline/read-error and attempt isolation live in the required Node regression suite.

Manifest v1 uses `cases[].{id,route,origin,purpose,usageSource,outputTokens,promptBytes,contentFrames,upstreamChunks,expectedStatus,request,upstream,chunks}`. File descriptors are `{file,sha256,bytes}`. `chunks` is a list of positive byte lengths over `upstream` without changing the bytes. Token totals are positive reported completion counts or `null` when absent/estimated; `contentFrames` is independent of both tokens and `upstreamChunks`. Replays that read arbitrary file blocks or ignore the lengths/gaps are useful diagnostics but do not reproduce captured upstream chunk segmentation/timing. The fixture contains no delays; a timing adapter needs its own approved schedule and evidence.

`autoclaw-duplicate-done-edge` is a required ordinary parity case: two upstream `[DONE]` frames, one byte-preserved `[DONE]` sentinel in the current Node capture, and matching Go semantics. The entire Node wire is retained without normalization. Historical manifests and goldens carrying `comparison: "spec-single-done"` cannot be reused as current evidence. This edge case is not part of the timed mix.

### Optional authorized redacted AutoClaw input

**Synthetic replay cannot satisfy the real-trace criterion.** An operator must separately approve a completed, fully redacted AutoClaw-direct capture prepared outside this repo. Provide *only* SSE bytes, post-redaction chunk lengths, and `approved-redacted.json` using this field contract:

| Field | Required value |
| --- | --- |
| `schemaVersion` | `1` |
| `origin`, `usageSource` | `authorized-redacted`, `reported` |
| `redactionReviewed`, `effectiveEgress` | `true`, `direct` |
| `approvalRef` | Opaque non-private operator approval identifier |
| `egressEvidenceSha256` | SHA-256 of separately reviewed sanitized per-attempt egress evidence |
| `upstream`, `chunks` | `{file,sha256,bytes}` descriptors for the SSE and chunk-length array |

Supply ~3,000 upstream chunks (accepted range 2,700–3,300) and real reported output usage; intake preserves the observed count rather than coercing it to 3,000. `autoclaw-direct-redacted-3000` describes the approximate chunk class, not a guaranteed output token count. The request paired with this capture is still synthetic (250,000 bytes). The importer checks shape, declared provenance and file hashes, not authorization or semantic redaction. Before importing, the operator must inspect the exact bytes to remove account/user identifiers, tool arguments/results, prompts, credentials, and sensitive text while retaining required shape and usage. Do not retrieve a capture with these tools, place raw or private captures in Git, or treat receipt fields as an access control.

## Capture Node wire and raw usage later

Use the immutable post-P1 + DONE-dedup source pin `15e4e8d74f571d433b42c2b8ce4c128e43235f31` in a separate clean checkout with approved local dependencies. Earlier Node captures and regression receipts tied to `f8e2f10622151c30a19ab53e4111f8b6b3daab6b` are historical only. The current pin is **not** an assertion that it contains the operator's coalescing patch, nor a GĐ0a image gate result. Run the targeted P1 and DONE regressions from that exact checkout with disposable state and no production credentials or network access. For an approved offline Linux shell with already installed dependencies, for example, from that checkout's `tests/` directory:

```sh
DATA_DIR="$DISPOSABLE_TEST_DIR" MODEL_CATALOG_SYNC=off \
DISABLE_BACKGROUND_TOKEN_REFRESH=1 DISABLE_POINTS_RECHECK=1 \
./node_modules/.bin/vitest run --reporter=json --outputFile="$ABS_RECEIPT_DIR/p1.json" \
  unit/autoclaw-queue-refusal.test.js unit/autoclaw-attempt-refresh.test.js \
  unit/stream-raw-accounting-53.test.js unit/passthrough-single-done.test.js
```

After independent review, create `regression-receipt.json` beside the actual JSON report: `{schemaVersion:1,sourceRef:<exact full commit>,exitCode:0,approvalRef:<opaque approval ID>,vitestReport:{file:"p1.json",sha256:<actual hash>,bytes:<actual size>}}`. The receipt binds a reviewed report; it is not a cryptographic signature. The capture rejects wrong source, dirty source, failed/skipped required assertions, mismatched hashes and malformed shapes. Never create a placeholder or guessed receipt.

```sh
node go-pipe/benchmark/fixtures/capture-node.mjs ABS_NODE_CHECKOUT ABS_FIXTURE_DIR ABS_RECEIPT_DIR ABS_NEW_GOLDEN_DIR
```

The capture uses retained `AutoClawExecutor` with a one-shot in-memory fetch seam, request translation, `handleStreamingResponse`, and the actual Node transform and completion callback. Only transport and persistence seams are substituted; background sync is disabled and `DATA_DIR` is an otherwise empty disposable sibling. Use an offline execution environment regardless. Store the private `goldens.json` and referenced wire bytes with their hashes, capture clock, raw usage and truncation flags. The suite in the receipt covers raw billing/DB/cost independently; capture itself **does not** create DB rows, simulate quotas/auth/routing, or produce timing data. Compare exact bytes when the lane promises it; otherwise compare decoded semantic events and terminal order, plus unbuffered raw accounting separately. Do not infer HTTP header, cancellation, or live egress parity from this harness.

## CPU mix remains unmeasured

`cpu-mix.json` is a stratification plan, not a telemetry snapshot. Verify effective egress on each attempt; configured proxy fields, traffic volume, and the operator's historic AutoClaw share are not CPU coverage. Keep all residuals in the denominator, including unclassified work. The measurement harness must identify the approved slim and **separately sourced coalesced GĐ0a** variants; keep quota, input, logging, live persistence and policy equal with Go+UDS. Use full-request CPU for speedup/coverage and report pure/UDS stream replay separately. A synthetic benchmark or a semantic golden alone cannot satisfy #72.
