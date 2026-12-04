# Gate #72 all-in-one build, staging, and ARM64 runbook

**Gate #72 remains NOT RUN.** This directory builds the verified response-replay team binaries (`gate72-replay-worker` and `gate72-replay-supervisor-team` wired with [`internal/attest`](../../internal/attest/attest.go)), normalizes known static plan defects into a **new** read-only staging root without copying old approvals, and documents the single isolated session on the ARM64 host.

## Scope and boundaries

- **Two control protocols, one branch and one session:** `measure/adapter/main.py` (`full-request` variants: `setup -> drain -> begin-measured -> drain -> end-measured -> collect -> shutdown`) and `measure/replay/main.py` (`response-replay` variants: `setup -> warmup -> begin-measured -> measured -> end-measured -> collect -> shutdown`) are pinned by SHA-256 in [`preflight.py`](../preflight.py). Both replay variants use `gate72-replay-supervisor-team`; full-request variants keep their separate protocol.
- **Provenance and `arm64_facts.py` unchanged:** [`arm64_facts.py`](../packaging/arm64_facts.py) still enforces `BLOCKED_ANCESTORS`; no excluded commits or fingerprint-spoofing modules are built or shipped here.
- **Node worker `allocatedBytes`:** [`measure/adapter/evidence.py`](../adapter/evidence.py) requires non-regressing cumulative `allocations.{method,before,after}` on every worker PID including Node. Go workers provide `runtime.ReadMemStats.TotalAlloc`; full-request variants with Node workers remain blocked on an approved Node allocation counter or contract revision.

## Step 1: Offline reproducible build on Linux ARM64

From a clean checkout of `test/gd1-72-all-in-one` (with output directory outside the repository):

```sh
./go-pipe/benchmark/measure/all-in-one/build-replay-arm64.sh \
  --out /tmp/gate72-build-arm64 \
  --arch arm64
```

This runs offline with `CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off`, verifies bit-exact `-a` rebuild reproducibility, runs `preflight.elf(..., supervisor=True)` to prove `REPLAY_STUB` / `STUB` markers are absent, and records `--inspect-elf` output in `/tmp/gate72-build-arm64/build-facts.json`.

## Step 2: Prepare fresh staging root (`prepare_replay_plan.py`)

Create a separate fresh stage root (never overwriting `/tmp/gate72-stage/plan-root` or copying its old `approval.json`):

```sh
FINAL_SHA="$(git rev-parse HEAD)"
python3 -B go-pipe/benchmark/measure/all-in-one/prepare_replay_plan.py \
  --source-plan-root /tmp/gate72-stage/plan-root \
  --stage-root /tmp/gate72-stage/plan-root-all-in-one \
  --worker-bin /tmp/gate72-build-arm64/gate72-replay-worker-arm64 \
  --supervisor-bin /tmp/gate72-build-arm64/gate72-replay-supervisor-team-arm64 \
  --integration-ref "git:$FINAL_SHA"
```

This automatically fixes the two static defects identified in handover `755ac12a`:
1. Adds the canonical `client` contract (`seeded-fixed-waves-v1`, `fresh-http1-loopback`, routes) to `profile/traffic.json` and updates `profile.trafficSha256`.
2. Removes non-timed `autoclaw-duplicate-done-edge` from `workload`, marks non-measure `edge` cases `eligible: false`, ensures `requests >= max(2, concurrency)`, and validates the result with `gate.load_plan()`.

It writes `/tmp/gate72-stage/plan-root-all-in-one.pending-review.json` outside the stage root with exact SHA-256 digests so `namdm-test-lead` can run the dedicated parity test and issue fresh signed receipts.

## Step 3: Dedicated parity run & reviewer sign-off (`namdm-test-lead`)

1. Run from an approved integration checkout inside `go-pipe/benchmark`:
   ```sh
   PIPE_INTEGRATION_REF="$FINAL_SHA" \
   go test -json -count=1 -run '^TestCapturedNodeGoldenParity$' . > /tmp/gate72-parity/go-test.json
   ```
   Also set `PIPE_FIXTURES_DIR`, `PIPE_GOLDENS_DIR`, `PIPE_ORACLE_EVIDENCE_DIR`, `PIPE_ORACLE_REF`, `PIPE_FIXTURES_SHA256`, `PIPE_GOLDENS_SHA256`, and `PIPE_ORACLE_RECEIPT_SHA256` per the benchmark README.
2. Independently review builds, sandbox isolation, and `pending-review.json`; sign `buildReceipt`, `parity`/`mix` receipts (as hashes changed), `adapterSandboxReceipts`, and `localApprovalFile` (`approval.json`) inside `/tmp/gate72-stage/plan-root-all-in-one`, then set inputs read-only.

## Step 4: Isolated execution on ARM64 host (one official session after 23:00 VN)

Use an isolated network namespace with `lo` up and private mount namespace hiding production state (`/home/ubuntu/9router/data`), while **keeping host `/sys/fs/cgroup` visible** so `_visible_cgroup_mount()` can verify the full hierarchy from `/` down to `/sys/fs/cgroup/gate72-serving` (do **not** use Docker `--cgroupns=private` or `--privileged`; if using Docker, only `--network=none --cgroupns=host` without exposing prod mounts or the Docker socket).

Run inside the isolated netns/mount namespace (root `UseCgroupFD` as verified for `/sys/fs/cgroup/gate72-serving`):

```sh
python3 -B go-pipe/benchmark/measure/preflight.py \
  --plan /tmp/gate72-stage/plan-root-all-in-one/plan.json \
  --check-linux-cgroup

# Proceed ONLY if preflight exits 0 (ADMISSION_READY_FOR_REVIEWED_RUN):
python3 -B go-pipe/benchmark/measure/gate.py run \
  --execute-approved-local-adapters \
  --plan /tmp/gate72-stage/plan-root-all-in-one/plan.json \
  --evidence /tmp/gate72-results/run-all-in-one

python3 -B go-pipe/benchmark/measure/gate.py analyze \
  --plan /tmp/gate72-stage/plan-root-all-in-one/plan.json \
  --evidence /tmp/gate72-results/run-all-in-one
```

After cleanup of `/tmp/gate72-*` and independent `namdm-test-lead` review of `observation.json`, record the factual outcome in [`docs/SLIM_VALIDATION.md`](../../../../docs/SLIM_VALIDATION.md).
