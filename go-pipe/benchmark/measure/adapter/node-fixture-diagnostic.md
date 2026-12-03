# Synthetic Node HTTP diagnostic

`node-fixture-serving.mjs` is a library for exercising bounded Node HTTP reads against the [synthetic Python fixture mock](fixture_runtime.md). It does not load application or provider code, change production transport policy, process prompts or credentials, launch workers, or authorize a gate run. It records no application, database, IPC, cgroup, or performance evidence. The native supervisor still rejects `setup`; this diagnostic is not its backend.

Use Node 24+ in a private disposable sandbox with external egress disabled. Call `startSyntheticNodeFixture({upstreamPort, syntheticToken, cases, schedules})` with the previously started mock's IPv4 loopback port, an ephemeral `benchmark-fixture-` bearer followed by 32 lowercase hex digits, a `Map` from fixture IDs to `{origin: "synthetic", route, bytes, sha256}` descriptors from the pinned fixture inputs, and `{warmup: Map, measured: Map}` maps from globally unique request IDs to fixture IDs. This library checks the supplied body pins; the caller owns trust in those pins and must not source them from the arriving network response. Use the same schedules when preparing the mock.

For each phase, open it on both runtimes, then send only direct HTTP/1.1 `POST /fixture/v1/diagnostic` requests with the exact loopback `Host`, `Content-Length: 0`, synthetic `Authorization: Bearer …`, and `X-Benchmark-Request-Id`. Do not send request bodies, provider traffic, or real credentials. Consume the response fully through HTTP framing, then drain both runtimes. Node returns raw upstream SSE (including an upstream queue event as upstream SSE, not an application refusal). Node drain checks that all scheduled streams have finished; it does not wait on a database or any other service. Call `finish()` after both phases and always `await close()` in `finally`. Known IDs repeated or sent out of phase poison the run, as do partial responses or mismatched body pins.

The returned in-memory record, `source: "synthetic-node-diagnostic-reads"`, measures byte lengths actually yielded by Node's HTTP body iterator and the SHA-256 of those bytes. HTTP parsing and buffering may merge or split mock writes. The artifact is intentionally incompatible with the gate's serving-read witness. Validate locally with:

```sh
node --test go-pipe/benchmark/measure/adapter/node-fixture-serving.test.mjs
python -B go-pipe/benchmark/measure/adapter/test_node_fixture_interop.py
```
