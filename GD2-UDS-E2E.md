# Private Unix socket / SQLite usage replay

This disconnected harness is an offline diagnostic, not production serving or gate evidence. From this export's root on Linux, with **native Node.js 22.15 or newer** and a local Go toolchain (module minimum Go 1.22), run:

```sh
node gd2-usage-e2e.mjs
```

The Node version floor is from [`module.registerHooks()`](https://nodejs.org/docs/latest-v22.x/api/module.html#moduleregisterhooksoptions), added in 22.15; flag-free [`node:sqlite`](https://nodejs.org/docs/latest-v22.x/api/sqlite.html) predates it in the 22.x line. This is an API-derived minimum, not an execution result on Node 22.23.1. The launcher requires native Linux file ownership/mode semantics. It will not choose a Windows named pipe, TCP listener, new runtime, or download. It builds the Go client offline with the local toolchain and no third-party modules. If native Linux Go is absent, supply a reviewed binary compiled from the same revision with `GD2_E2E_GO_CLIENT=/absolute/path/to/gd2-usage-e2e node gd2-usage-e2e.mjs`; no Node substitute is accepted.

The listener is the real `listenPrivate` and `createPrivateHandler`, using fresh IPC and peer tokens and an isolated `0700` directory with a `0600` filesystem socket. The Go client uses only `DialContext(..., "unix", ...)`, with no proxy or redirect. The launcher adapts the authenticated `IncomingMessage` to a `Request` without creating any extra proof headers, and dispatches to the unchanged usage route. The only module bindings supplied by the harness are the route's project aliases, the export's pricing alias, and the production DB driver reference redirected to the real native SQLite adapter on an explicit temporary file. No production driver, Next build, provider transport or real credentials are required.

A successful run verifies missing, malformed, incorrect, and duplicate IPC proofs fail; the first valid callback commits before the harness drops the ACK by closing that Unix connection; the real Go outbox reopens and replays, receives its ACK, and compacts; a changed replay is rejected; and an independent SQLite reader sees one unchanged fact and one usage row after the writer closes and the DB reopens. The outbox is reopened within one process: this tests durable replay, not process-crash or power-loss recovery. Temporary DB/socket/client artifacts are removed at exit. This does not exercise the real canary PID 1 supervisor, its inherited control FD, Next integration, or Go edge.

Local validation: Node 24.12.0 on Windows parsed the launcher, correctly refused the unsupported platform, and passed the existing four native on-disk SQLite accounting tests. Go 1.25.5 on Windows compiled the client for Linux amd64 offline. WSL Linux did not have native Node; the actual authenticated Unix socket transaction has not been run here.
