# Offline gate #72 replay components

See the [persistent replay adapter](ADAPTER.md) for the separate worker/supervisor lifecycle. It is not this one-request diagnostic path and still fails closed without an independently reviewed run-local attestor.

**Not a runnable adapter and not acceptance evidence.** The `pipereplay` worker processes one local request and exits. This collector checks its reports against a deterministic gate job and packages components for later review. It does not launch any processes, create any cgroups, generate approvals, run timed windows, or write `observation.json`. Do not register this tool as an adapter or use single-request worker execution as a persistent-process CPU benchmark.

Build the worker from `go-pipe/benchmark` with approved Go (example):

```sh
GOTOOLCHAIN=local CGO_ENABLED=0 go build -trimpath -buildvcs=false -o "$ABS_OUT/pipereplay" ./cmd/pipereplay
```

The [worker](../../cmd/pipereplay/README.md) takes the approved manifest/golden hashes, request case, variant and coalescing window through CLI flags. For diagnostic job binding add `-replay-job-sha256 "$JOB_SHA256" -replay-request-id "$UNIQUE_REQUEST_ID"`. The job must bind that worker executable's actual SHA-256. The worker hashes its own executable path as a local check; this is not an independently observed running-process identity or a reviewed build receipt. Use a private immutable executable tree and record launch provenance separately. Obtain any approvals and review evidence independently; the worker never verifies those approvals.

The caller must stage `index.json` with `{"schemaVersion":1,"jobSha256":"<SHA-256 of exact job.json bytes>","reports":[{"file":"request-01.json","sha256":"<actual SHA-256>","bytes":1234}, ...]}`. Include only the job's measured reports, not warmups, with one unique request ID per report. Put the local report descriptors relative to the index directory. The collector accepts only a single-case scheduled `response-replay` job with an eligible 200 stream and positive unbuffered reported tokens. `--output` must be new and separate from read-only inputs.

```sh
python3 go-pipe/benchmark/measure/replay/collect.py \
  --plan "$PLAN" --job "$JOB" --index "$INDEX" --output "$PRIVATE_RESULTS/replay-components.json"
```

The collector checks bounded artifacts, scheduled job, executable and manifest identity, oracle references, status and raw usage, complete observed segment transfers, client timings, and transport applicability. It returns a `clientSamples` object and an AF_UNIX `ipcTrace` for UDS (`null` in pure mode). Keep the original worker reports available for independent review. Hash bindings detect inconsistency; they cannot prove which process produced a document. The collector neither executes the worker nor establishes whether indexed samples were collected after warm-up or at the planned concurrency.

Before a gate run, a reviewed persistent worker harness still needs to separate fixture preparation, warm-up, measurement and drain; count all serving workers and exclude the case generator/client/sampler as required; confirm the actual cgroup hierarchy, profile, process identity, approval and timing window; and measure RSS, allocations, and exclusive CPU attribution. Current UDS diagnostics include both ends of the AF_UNIX socket in one process, so they cannot demonstrate client-side CPU exclusion. No CPU/token gate threshold or full-request speedup is established by these components.
