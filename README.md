# Gate #72 offline components

This branch is an independent tooling export, not a serving build or a merge candidate. The first export contains the reviewed-scope measurement tooling from `335ed4316e2a04539b0348e2b68ba47da68a2755`, including protocol source from `3ed1eca018bf05518c4ed48dcfb221b9f49f2655`. No application/provider history, private captures, approval, or production state is included. The fixture manifests and Node oracle captures used by the real gate are separate, controlled inputs and are not supplied here.

The analysis helpers and offline contract tests can be used without the serving application. From `go-pipe/benchmark/measure`, run `python -m pytest -q test_gate.py test_evidence.py` and, in a separate process with both the current directory and its `adapter` directory on `PYTHONPATH`, `python -m pytest -q adapter`. Build and test the Go protocol executable separately as described in the [supervisor README](go-pipe/benchmark/measure/adapter/supervisor/README.md). This protocol build intentionally refuses `setup`; do not put it in a gate execution plan.

## Available components

- [Packaging facts and SSE coalescer](go-pipe/benchmark/measure/packaging/README.md): offline AArch64 ELF/file inventory and an opt-in, byte-preserving response body transform; neither is a serving build.
- [Node fixture diagnostic](go-pipe/benchmark/measure/adapter/node-fixture-diagnostic.md): actual HTTP read sizes and hashes from synthetic loopback traffic, not app serving or DB/IPC evidence.
- [Segmented replay and persistent synthetic worker](go-pipe/benchmark/cmd/pipereplay/README.md): pure and Unix socket modes plus a bounded serial stdio protocol. The worker pins its synthetic inputs at startup and reports actual replay facts; it does not isolate the two socket peers, run the gate, or produce a qualifying observation. The [offline collector](go-pipe/benchmark/measure/replay/README.md) is a separate one-shot evidence checker, not a persistent-worker runner.

## Run from a clean checkout

- [Three-way HTTP fixture comparator](go-pipe/benchmark/measure/neutral-comparator/README.md): `node go-pipe/benchmark/measure/neutral-comparator/comparator.mjs`. Node 22+ and local Go; runs two public fixtures through three real HTTP lanes with a private Go Unix-socket hop and verifies stream bytes and file-backed accounting. This is a separate, synthetic comparison track, not the original gate.
- [Pure and split-PID replay](go-pipe/benchmark/measure/replay/OFFLINE.md): `python3 go-pipe/benchmark/measure/replay/run-offline.py --output "$HOME/gate72-replay-001"`. Linux, Python 3.11+ and local Go 1.22+ or a trusted SHA-pinned Linux binary. The output directory must be new; it contains `wall-diagnostics.json` on success.

## Gate status: not run

Code still needs vetted comparable serving source pins, real builds for all three variants, supported fixture transport and application instrumentation, a real supervisor backend, and gate-integrated replay with separately counted serving workers. The historical application pins are not suitable for this export's build scope. The Linux host operator must provide sanctioned containment and prearranged placement, and an independent reviewer must verify the builds, instrumentation, sandbox and exact plan. No full-request results, CPU results, `buildReceipt`, or sandbox approvals are supplied. Do not invoke `gate.py run` with this export alone.
