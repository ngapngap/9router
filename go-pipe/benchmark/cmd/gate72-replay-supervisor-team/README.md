# Gate #72 team replay supervisor

Implements the response-replay protocol from [checkpoint 7400550393](https://github.com/ngapngap/9router/issues/72#issuecomment-7400550393): `setup → warmup → begin-measured → measured → end-measured → collect → shutdown`, using the pinned persistent Go worker. Pure mode replays in-process in the worker; UDS mode uses authenticated local AF_UNIX peers across two processes. Collect binds the measurement window, worker allocations, measured request reports, deduplicated SSE and (UDS only) the IPC trace. The Python collector owns RSS and verifies the observed SSE and transfer boundaries independently.

Setup returns `excludedPids: []` as required by [the Python driver](../../measure/replay/main.py); its collector already excludes the supervisor and driver. The supervisor accepts a same-owner `job.json` at `0664` (gate under umask `0002`) inside the checked `0700` directory, but rejects world-writable jobs and group/world-accessible numbered control files. Responses are published atomically without overwrite.

Runtime attestation is wired directly through [`internal/attest`](../../internal/attest/attest.go): preflight and collect verify `localApprovalFile`, `adapterSandboxReceipts`, all five `profileArtifacts`, and fixture hashes from the pinned plan root, then inspect live Linux `uname`, `cpuset`/`cpu.max`/`memory.max`/`cgroup.procs`, netns/interfaces/routes/sockets, sanitized process environs, open worker FDs, and executable identity before exclusively writing `observed-profile-*.json` and `isolation-attestation.json`.

**Gate #72 remains NOT RUN.** Cross-build and unit tests on Windows/Linux amd64 do not constitute native ARM64 benchmark evidence or operator gate sign-off.

## Offline build and inspection

Use a pinned Go toolchain (receipt built with Go 1.25.5), `OUT` an existing absolute directory outside the checkout, and run from `go-pipe/benchmark`:

```sh
export CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOOS=linux
for arch in arm64 amd64; do
  for role in supervisor-team worker; do
    GOARCH="$arch" go build -mod=readonly -trimpath -buildvcs=false \
      -o "$OUT/gate72-replay-$role-$arch" "./cmd/gate72-replay-$role" || exit 1
  done
done
# On Linux amd64, inspect either architecture without executing the inspected file:
"$OUT/gate72-replay-supervisor-team-amd64" --inspect-elf "$OUT/gate72-replay-supervisor-team-arm64"
```

Go 1.27.4 is a different build input; do not expect its SHA-256 to match Go 1.25.5. Inspector output is unreviewed build metadata, not a reviewed build or sandbox receipt.
