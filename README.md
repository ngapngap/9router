# GÄ2 offline validation handoff

**Source pin:** `12ba08496d2fd9169269089be5dd1cad5abd1c8f` (`work/gd2-direct-canary`). Its tip is a benchmark-only test fix. The common ancestor with the benchmark-supervisor worktree at `3ed1eca018bf05518c4ed48dcfb221b9f49f2655` is `451e0f82a378baee35ff6684ed9c964fd3eacccc`. The `supervisor`, `ipcv1`, and `usage` paths are unchanged from `90405f3ed2e9dcda4eaea58e18fbb453951e17b3`.

> [!IMPORTANT]
> Do not use the source pin as a build or promotion ref. Its ancestry includes provider fingerprinting changes, and the full Linux entrypoint depends on the excluded edge/benchmark tree. The package below is a standalone **test-only** subset, not a deployable canary and not a replacement for the full runtime evidence.

## Scope and reproduction

Original reviewed source archive SHA-256 `e380b25fddc0e9fc778b2dd6e1c8ec9682e754781e49fbb6f327f1545790aee7`. It contains only the named Go IPC, outbox, and supervisor helper packages; shared contracts/vectors; private peer and database callback code/tests; and explicitly scoped support files. Its sole `open-sse` path is the pricing calculation module, not a transport, executor, or provider identity implementation. No benchmark sources, provider transport or rewriting code, lockfile, dependency directory, packaged binaries, live configuration, or secrets are included.

The source wrapper supplies a dependency-free `go.mod`. `lifecycle_subset_linux.go` contains unchanged helper definitions extracted from the pinned `run_linux.go`, omitting `Run`, its edge import, and unused constants. `custom-server.cjs` is the unchanged pinned CommonJS source under a new filename to coexist with the harness's ESM `package.json`; only the test's import path was updated. The harness package, Vitest aliases, and migration smoke script are validation-only. The callback tests use their original mocks around the DB driver and callback trust; the in-memory SQL, usage codec and repository code are real.

From `go-pipe` in the extracted bundle, set `GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOWORK=off`:

```sh
go test -count=1 ./internal/ipcv1 ./internal/usage ./internal/supervisor
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath ./internal/ipcv1 ./internal/usage ./internal/supervisor
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go test -c -trimpath -o supervisor.arm64.test ./internal/supervisor
```

From the bundle root, with Node 24 and a cache that already contains Vitest and its dependencies:

```sh
npm install --offline --ignore-scripts --no-audit --no-fund --no-package-lock -D vitest@4.0.16
node node_modules/vitest/vitest.mjs run tests/unit/go-pipe-ipc-v1.test.js tests/unit/pipe-usage-rpc.test.js
node --test tests/unit/custom-server-private-peer.test.cjs
node migration-smoke.mjs
```

## Standalone on-disk accounting

Run `node --test offline-accounting.test.mjs` using Node 24.12.0. This path selects the real native SQLite adapter in an owned temporary directory and executes the exported migration registry and indexes. Only database selection and resolution of the existing pricing module are scoped to this standalone package. It exercises the actual usage codec and persistence service, downstream of HTTP/UDS authorization; it does not modify or test the frontend trust boundary, import the serving application, or run the full production upgrade process. Request-details settings use the existing fallback when the full settings repository is absent.

With the offline hook, the writer must complete an outermost native SQLite transaction. An independent read-only connection then verifies the marker hash and the actual usage row, and the observer syncs its bounded private ledger before acknowledging. Drain closes and reopens SQLite, checks the rows again, and returns the complete ledger only if the bound record count matches. Exact replay and new inserts are separate; malformed batches, ID collisions and rolled-back batches do not produce observations. Observer failure withholds success and poisons the session; it does not roll back a database commit that already completed. An exact replay remains idempotent. Use only synthetic IDs and disposable data. The output is deliberately not a gate evidence artifact or reviewer receipt.

## Observed results

| Check | Result |
| --- | --- |
| Windows Go 1.25.5 | IPC, outbox and admission packages pass |
| WSL Linux amd64 | 20 Go top-level tests pass: shared IPC vectors (6), outbox durability/replay and file guards (9), admission/child-control/socket-mode/readiness helpers (5) |
| Linux ARM64 | Three isolated packages cross-compile and a supervisor helper test binary builds; not executed. Helper test binary SHA-256 `22b49916e5b0bed29d44f48e479b7a8b17e5be72496361cf8906b7b28de0c334` |
| Node 24.12.0 + offline Vitest 4.0.16 | 18 IPC vectors/contract tests and 5 in-memory SQLite callback tests pass, including replay idempotence, changed facts, and atomic rollback |
| Node SQLite migration smoke | Fresh bootstrap reaches registered version 4 and installs `factHash`; not an on-disk upgrade/production migration test |
| Node custom-server private peer | TCP header-spoof prevention passes; three Unix-socket tests skipped on Windows and Linux Node was unavailable locally |

No build of the real canary command or image, full child process lifecycle, end-to-end Go-to-Node UDS, ARM64 runtime, external traffic, or gate execution. No repository changes or commits, no push, and no production/host configuration changes.
