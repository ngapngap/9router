# Provider-neutral offline HTTP comparator

This is a clean-room synthetic diagnostic, **not** the historical slim/coalesced runtime, the repository application, or gate #72. It measures no CPU quota or provider behavior. No provider modules, credentials, environment-derived endpoints, production DB, app logging, outbound requests, or gate receipts are used.

## Run

With Node 22+ (API floor; locally validated on 24.12.0) and a local Go toolchain (verified with Go 1.25.5), run from the repository root:

```sh
node go-pipe/benchmark/measure/neutral-comparator/comparator.mjs
node --test go-pipe/benchmark/measure/neutral-comparator/comparator.test.mjs
```

Set the optional positional iteration count to `1`–`100` (default `12` per fixture). Linux amd64/arm64 is the native target. On Windows the same command needs an already installed and running-capable WSL distro named `Ubuntu`, and a Windows temp directory reachable as a mounted path from that distro. Windows Node owns all three IPv4 loopback servers; the compiled Linux worker and its private bridge run in WSL. No networking bridge or Unix-socket emulation is used. Windows output omits wall times, and is smoke-test evidence only. No npm packages, Go module downloads, WSL installations, or host configuration changes are performed. The runner uses a fresh temporary workspace and a short private Go socket directory; both are removed after normal completion. Run only with trusted local Node, Go, and (on Windows) WSL executables on PATH, and a private disposable local environment.

## What the runner verifies

- Each sequential lane uses real IPv4 loopback HTTP/1.1, a fresh synthetic bearer, exact scheduled IDs and fixture names, the same strict ingress policy, the same two synthetic fixture cases, and the same Node SSE serializer.
- `fixture-node` emits each event separately; `fixture-node-coalesced` batches the **entire** tiny fixture response into one write after sync, intentionally delaying the first event. This is not a time-window coalescer. `fixture-go-uds` performs the neutral transform in a separate Go worker behind a private stdio bridge whose worker hop is a real Linux `AF_UNIX` connection. The bridge overhead is included and labeled.
- Warm-up and negative cases check the fixed route, token, unsupported headers, duplicate JSON fields, unknown or mismatched fixture IDs, and replay denial. Actual measured streams must match independent semantic expectations and exact downstream byte digests across all three lanes, including a single terminal sentinel.
- Each successful handler appends and file-syncs its observed response digest and unit total before transmitting the terminal sentinel; the runner then independently reads and validates the ledger. This is a diagnostic file journal, not production billing, a database transaction, or crash-durability proof for the temporary directory.
- `responseWrites` counts application `res.write` calls, not packets, OS syscalls, or client read boundaries. Native Linux elapsed time includes client parsing, fsync, server work and bridge overhead in a fixed run order; it is a local diagnostic wall time, not an apples-to-apples benchmark, a CPU result, or authorization for any gate or deployment.
