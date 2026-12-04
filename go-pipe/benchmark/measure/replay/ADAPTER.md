# Persistent response-replay adapter for gate #72

**Gate #72 remains NOT RUN.** These components do not serve full requests, exercise production policy or accounting, or generate approved receipts. `go-pure-replay` runs the response pipeline in one persistent Go worker. `go-uds-replay` uses authenticated AF_UNIX peers between the same worker and a separate supervisor/client process. The Python driver runs setup, warmup/drain, one measured window, collect and shutdown; it independently checks ordered SSE/usage, fixture reads and (for UDS) IPC boundaries before publishing observation data.

## Build and inspect offline

From `go-pipe/benchmark`, with `ABS_OUT` an existing absolute output directory outside the checkout:

```sh
export CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOOS=linux
for GOARCH in amd64 arm64; do
  for role in worker supervisor; do
    GOARCH="$GOARCH" go build -mod=readonly -trimpath -buildvcs=false \
      -o "$ABS_OUT/gate72-replay-$role-$GOARCH" "./cmd/gate72-replay-$role" || exit 1
  done
done
# On Linux amd64 (or use the arm64 inspector on Linux arm64):
for bin in "$ABS_OUT"/gate72-replay-*; do
  "$ABS_OUT/gate72-replay-supervisor-amd64" --inspect-elf "$bin" || exit 1
done
```

The inspector emits unreviewed architecture, size and SHA-256 facts, not proof that a reported build was reviewed or that it ran. Do not deploy or use these binaries as approved gate inputs.

## Runtime contract and admission

The plan pins the executable `measure/replay/main.py` and exactly `['--config', '<relative config file>']` for each replay variant. Gate adds the canonical plan, job and evidence paths and starts a private process group. Input and output trees must be separate; the output job directory is owned by the driver user at mode `0700`. Artifact descriptors have `file` (relative to input root), `sha256` and optionally `bytes`.

Each config has exactly seven top-level keys:

| Key | Value |
| --- | --- |
| `schemaVersion` | Integer `1` |
| `variant` | `go-pure-replay` or `go-uds-replay`, equal to the job variant |
| `ref` | Exact immutable adapter ref from the job |
| `supervisor` | Native supervisor executable descriptor |
| `workers` | Exactly `go`, with `executable` and `buildReceipt` descriptors |
| `cgroup` | Canonical delegated cgroup v2 leaf under `/sys/fs/cgroup` |
| `modules` | Exactly `gate.py`, `golden_evidence.py`, `runtime_evidence.py`, `adapter/evidence.py`, `replay/evidence.py`, pinned in their driver-relative measure tree |

The independent Go `buildReceipt` uses `schemaVersion: 1`, a nonempty `reviewer`, `kind: reviewed-local-adapter-build`, exact `variant`, `ref`, `role: go`, `executableSha256`, and `buildAndEntrypointVerified: true`. The plan's separate local approval file binds the exact plan hash and provides `adapterSandboxReceipts[variant]`. Each sandbox receipt binds `schemaVersion: 1`, a nonempty `reviewer`, `kind: reviewed-local-adapter-sandbox`, `planSha256`, `configSha256`, and `variant`. It must explicitly attest all nine flags: `disposable`, `externalEgressDisabled`, `noRealCredentialsOrProductionState`, `readOnlyApprovedInputs`, `privateProcessAndFilesystemContainment`, `outsideCleanupArmed`, `preconfiguredCgroupPlacement`, `authorizedFixtureTransport`, `instrumentationReviewed`.

The operator prepares a dedicated disposable sandbox and pre-delegates its empty Linux cgroup v2 leaf. Worker launch uses Go's `UseCgroupFD` to place the process in the existing leaf; the driver and supervisor/client stay outside. The leaf must return to empty at shutdown. No sudo, permission changes or process migration as a workaround. The driver measures kernel CPU deltas and polls RSS at 25 ms; without an in-window sample it refuses rather than substituting a value. Go `TotalAlloc` is cumulative heap bytes; unattributed cgroup CPU stays in `other`.

Read-only check from the checkout root:

```sh
python3 go-pipe/benchmark/measure/preflight.py --plan "$PLAN" --check-linux-cgroup
```

## Default intentionally fails closed

This supervisor ships `unavailableAttestor` (`approved run-local profile and isolation attestor not implemented`). If reached in a diagnostic lifecycle, `collect` writes `worker-metrics.json`, `replay-results.json`, `wire-*.sse`, and UDS `ipc-trace.json`, then fails without a collect response or `observation.json`. Preflight rejects this known incomplete build. A separately reviewed attestor must bind run-local profile evidence and isolation to the exact job, observed window and measured request IDs. Plan copies, synthetic attestations and protocol/cross-build checks do not qualify as arm64 gate evidence.
