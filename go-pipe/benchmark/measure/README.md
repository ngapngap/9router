# #72: local CPU benchmark and evidence gate

This is standalone tooling, not production wiring. `gate.py` uses Python 3.11+ and no external packages. It does not contain a production endpoint, coalesced Node build, or full-request Go+Node adapter. The Go `pipereplay` command is a response-only building block; its measurements **cannot** stand in for Go+UDS full-request CPU. No gate result is implied by this code or by synthetic replay.

## Later: prepare one approved local plan

Use a disposable Linux environment with external egress disabled, cgroup v2, a private local mock upstream, empty test credentials, separate disposable data directories, and approved, prebuilt adapters. Do not use an existing production container, database, credential, daemon, or remote endpoint. Stage the plan and every referenced input under a private root, read-only to the adapters; store generated evidence separately. Do not commit private captures, operator receipts, config or logs. A human reviewer must verify the underlying artifacts, not simply fill in boolean fields. Evidence hashes detect mismatches; they are not digital signatures or a sandbox.

`plan.json` version 1 has these fields:

| Field | Contract |
|---|---|
| `schemaVersion`, `environment` | `1`, `isolated-local-replay`. |
| `seed`, `rounds`, `warmupRequests`, `concurrency`, `timeoutSeconds` | Integer seed, at least 3 measured rounds, positive warm-up/concurrency, and finite per-job timeout. Jobs are serial with deterministic randomized block and variant order. Compared variants in each block receive the same request-order/traffic seed. |
| `fixtures` | Descriptor for the #70 v1 `manifest.json`. Each case's `request`, `upstream`, and `chunks` paths are relative to the manifest directory, all with SHA-256 and byte count. The chunks sidecar preserves original read segmentation; whole-file replay alone is diagnostic. |
| `profile` | `cpuMax` as literal cgroup `cpu.max` (`quota period`), `cpuset` (`cpuset.cpus.effective`), `memoryMax` (`memory.max`), `nodeCoalesceUs` and `goCoalesceUs` (positive ≤3000), and `trafficSha256`, `loggingSha256`, `dbSha256`, `policySha256`, `hostSha256`. |
| `profileArtifacts` | Descriptors keyed by `traffic`, `logging`, `db`, `policy`, `host` matching the profile hashes. Freeze workload arrival, pacing/fragmentation, fixture remaps, logger level/sink, DB seed/config and write policy, routes, host/runtime and CPU placement. Only the intended implementation/transport/coalescing may vary. |
| `workload` | Map keyed by case ID with `{requests, mixCount, eligible}`. `requests` is the number in each single-case measured block (≥2 and ≥concurrency), `mixCount` is the integer representative count in a mixed block, `eligible` is an explicitly reviewed boolean. Model the residual population, not just Go-eligible cases; do not infer CPU share from traffic share. Expected refusals can be measured as residual cases; externally supplied reviewed fixture manifests may also include other lowercase route identifiers as residual-only lanes. |
| `measureFullMix` | `true` schedules a real concurrent mixed-traffic measurement on each full-request variant; `false` requires separately verified combined-load projection evidence. |
| `adapters` | Map keyed by `slim`, `gdoa-coalesced`, `go-uds`, `go-pure-replay`, `go-uds-replay`. Each entry has `ref` (`git:` + full 40-digit commit ID or `sha256:` + 64-digit digest), `executable` descriptor and `args` argv array. Use an approved local executable or executable script with absolute interpreter in its shebang. No URL arguments. |
| `review` | `authenticCase` plus the receipt descriptors listed below. |
| `localApprovalFile` | For `run` only: relative path to separate reviewer JSON containing `schemaVersion:1`, `planSha256` of the exact completed plan, `reviewer`, `approvedForLocalExecution:true`, `noProductionOrExternalNetwork:true`, `sandboxEgressDisabled:true`. |

A descriptor is `{"file":"relative/path","sha256":"64 lowercase hex characters"}` with optional `bytes` unless the fixture schema requires it. Paths must resolve inside their containing private root. Review receipt JSON has `schemaVersion:1`, a nonempty `reviewer`, and the fields below. Nested evidence descriptors in these receipts are relative to the plan root.

| `review` key | Receipt fields besides schema/reviewer |
|---|---|
| `parity` | `kind:"post-p1-semantic-parity"`, exact adapter `refs` map, `fixturesSha256`, `requiredCoverageComplete:true`, `oraclePostP1Verified:true`, `applicableByteParityVerified:true`, `queueAndProtocolEdgeCasesVerified:true`, integer `requiredChecks` and `passingChecks`, `checkedCaseIds` (all manifest IDs), descriptors `oracleRegressionEvidence` and `goldenReport`. Review the protocol/AD-2/AD-5 matrix, including queue behavior, truncation/abort, and raw vs. wire usage; a green subset is not 100% parity. |
| `coalescedBaseline` | `kind:"coalesced-baseline"`, exact `ref` of GĐ0a coalesced, `postP1Verified:true`, `coalescingVerified:true`, `windowUs` matching `nodeCoalesceUs`, `coalescingSourceEvidence` descriptor showing the approved implementation/provenance. |
| `mix` | `kind:"representative-cpu-mix"`, `basis:"reviewed-effective-lane-and-request-mix"`, exact `profile`, `fixturesSha256`, `workload`, `covers100Percent:true`, `effectiveLanePopulationEvidence` descriptor. Include effective direct/pool/proxy and noncandidate workload equivalence and aggregate request weights, with evidence of how the fixture lanes cover the entire baseline request mix. |
| `redaction` | `kind:"authorized-redacted-autoclaw"`, `case` matching `authenticCase`, exact manifest `fixture` object, `redactionVerified:true`, `reportedUnbufferedTokensVerified:true`, `authorizedIntakeEvidence` descriptor. Gate requires a measured eligible `authorized-redacted` AutoClaw direct capture in the ~3k-chunk band (2,500–3,500). The golden matrix also needs Chat→Responses and 250 KB prompt × 200/3,000 reported-token cases. |
| `projection` | Only when no full mixed block. `kind:"bounded-full-mix-projection"`, exact `workload`, `fixturesSha256`, `refs`, `profile`, `representativeUnderCombinedLoad:true`, `residualPathMeasured:true`, `denominatorLowerBoundValidated:true`, `combinedLoadEvidence` descriptor, and nonnegative `extraCpuUsPerMixRequestUpper`. Document why the measured case costs, including Go+UDS residual routing, and overhead upper/lower bounds remain valid under combined load. No automatic extrapolation from only eligible lanes. |

## Adapter execution and evidence

After approval, from a sanctioned host and sandbox, the operator can choose one of these commands (not necessary for editing/review):

```sh
python3 gate.py run --execute-approved-local-adapters \
  --plan /private/bench/plan.json --evidence /private/results/run-001
python3 gate.py analyze \
  --plan /private/bench/plan.json --evidence /private/results/run-001
```

`schedule --plan /private/bench/plan.json` emits exact jobs for an offline adapter and exits 2 with `NOT_RUN`/`STOP`, never a gate result. `analyze` never executes adapters. `run` refuses to overwrite an existing results directory, invokes preapproved argv without an implicit shell and without inherited proxy or credential environment, and appends `--plan ABS --job ABS --evidence ABS`. Jobs use private working/home/temp directories and separate stdout/stderr files. A timeout/nonzero exit stops execution and cannot pass the gate. The runner is not a sandbox: enforce disabled egress, cgroup limits, process isolation and cleanup outside it; trusted adapters remain responsible for starting and stopping every worker. On Windows, analyze evidence from an approved Linux run; do not substitute process or host time for Linux cgroup counters.

Each `job.json` binds the immutable ref and executable hash, exact plan hash, variant/scope, round, case(s), request counts, input hashes including segmentation, profile and same-seed parameters. Run cold process setup and warm-up/drain **before** reading the pre-window counters; exclude mock/client/sampler from measured CPU, isolate all serving workers, include final writes/accounting and drain before reading post-window counters. In `full-request` runs, include request processing, policy, DB/usage, response path, and Go+Node IPC where applicable. `response-replay` includes only stream replay work; compare pure vs UDS diagnostics without subtracting them from, or substituting them for, measured full-request CPU. Capture local cgroup/kernel files rather than timing a process that merely starts another server.

Each planned results subdirectory (`rNNN-CASE-VARIANT`, case `__mix__` for mixed blocks) must contain `observation.json`. It holds:

- `job`: exact parsed `job.json` object.
- `isolationProof`: run-local receipt descriptor. The receipt has `kind:"cgroup-v2-local-run"`, exact `job`, and explicit true values for `disposable`, `noExternalNetwork`, `noProductionCredentials`, `allWorkersCounted`, `clientAndMockExcluded`, `warmupExcluded`, `drainedAccountingIncluded`, `unchangedEffectiveCgroup`, `fixtureHashesVerified`, `buildIdentityVerified`, `scopeVerified`. Run-local `cpuMax`, `cpuset`, `memoryMax`, `cpuStatBefore`, `cpuStatAfter` descriptors identify raw files. Verify effective quota/affinity through parent cgroups too, and no job-to-job resource/policy drift. Bind the capture and verify argv/traffic/DB/log settings in the attestation, not merely the planned strings.
- `clientSamples`: run-local descriptor for `{"schemaVersion":1,"requests":[...]}`. Each sample has unique `id`, fixture `case`, true `success` (expected outcome reached), true `semanticMatch` (independently compared with the corresponding golden), integer `status` (expected fixture status, including a validated refusal), `usageSource`, unbuffered `outputTokens` (null for `none`/`estimated`), verified `upstreamChunks`, integer `e2eUs`, and `ttftUs` (first semantic output token; null if no such token). Use monotonic wall timestamps. No made-up TTFT or tokens for a refused/empty stream.
- `peakRssBytes`, `allocatedBytes`, `phaseCpuUs:{request,response,ipc,other}` (exclusive attribution, summed to measured CPU); `metricMethods:{rss,allocations,phaseAttribution}` describes actual measurement/instrumentation. Where sampling is used, keep unassigned CPU in `other` and document attribution uncertainty. Treat language-specific allocation metrics as diagnostics, not comparable thresholds. Do not pass a made-up breakdown.

## Interpreting the report

Per-job CPU = cgroup `user_usec + system_usec` delta, verified against `usage_usec`. Divide by completed measured requests, unbuffered reported output tokens, or actual upstream chunks separately. Wall latency/token is sum of E2E client durations for requests with reported tokens divided by those tokens. Mixed CPU/token, if shown, amortizes CPU including residual cases over reported output only. TTFT uses per-job nearest-rank p95/p99; metrics contain per-round values and min/median/max across rounds. `cpuUsPerUpstreamChunk` is not CPU/token; the historical `0.448 ms/token` number is not used without independent unit and workload equivalence.

Gate checks: 100% required golden parity; both pure and UDS response replay **<0.15 CPU ms/output token** on authentic input; every eligible case **≥2.5×** CPU/request improvement against GĐ0a coalesced; eligible lanes **≥60%** of GĐ0a baseline CPU, calculated from weighted case CPU/request; full mix **≤40%** of GĐ0a baseline (also report vs slim). Within validated repeats use the worst observed candidate vs best observed baseline or eligible-lower/residual-upper coverage; these are empirical bounds, not statistical guarantees. With no mixed block, sum weighted measured candidate upper costs plus reviewed extra overhead and divide by the weighted conservative baseline lower costs. No earlier benefit is added twice.

Exit codes: `0` = numeric and evidence checks passed; still only eligible for operator review, never a deploy permission. `1` = complete evidence and at least one threshold/golden failed. `2` = missing, mismatched, unverified, or otherwise indeterminate evidence. Both `1` and `2` mean stop, retain Node, and do not promote. New unit tests are code only; `python3 -m unittest discover -s go-pipe/benchmark/measure` is for later authorized verification, not benchmark evidence.
