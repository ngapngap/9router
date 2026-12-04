# Gate #72 team replay supervisor

Implements the response-replay protocol from [checkpoint 7400550393](https://github.com/ngapngap/9router/issues/72#issuecomment-7400550393): `setup → warmup → begin-measured → measured → end-measured → collect → shutdown`, using the pinned persistent Go worker. Pure mode replays in-process in the worker; UDS mode uses authenticated local AF_UNIX peers across two processes. Collect binds the measurement window, worker allocations, measured request reports, deduplicated SSE and (UDS only) the IPC trace. The Python collector owns RSS and verifies the observed SSE and transfer boundaries independently.

Setup returns `excludedPids: []` as required by [the Python driver](../../measure/replay/main.py); its collector already excludes the supervisor and driver. The supervisor accepts a same-owner `job.json` at `0664` (gate under umask `0002`) inside the checked `0700` directory, but rejects world-writable jobs and group/world-accessible numbered control files. Responses are published atomically without overwrite.

**Gate #72 remains NOT RUN.** The shipped `unavailableAttestor` fails closed at collect, after diagnostic reports, without a successful collect response or an observation. Preflight retains its `REPLAY_STUB` rejection. A separately reviewed runtime evidence provider must be integrated via `Attestor` in `control.go`; copying plan inputs or generating self-approved evidence does not satisfy that contract. The synthetic attestor is test-only.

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
