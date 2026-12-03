# Gate #72 native supervisor protocol

**Not runnable for #72.** This command implements the external supervisor control protocol and a read-only preflight. The shipped backend deliberately refuses `setup`: no serving or fixture process starts, no ready roster or observation is returned, and no cgroup is created or modified. The synthetic tests exercise protocol mechanics, not isolation or measurement. Do not stage this binary in an approved run plan.

`control.go` implements the seven numbered exchanges with `../main.py`, including exact job and ordered operation binding, a bounded JSON reader, rechecking the measurement window, and atomic no-overwrite publication. The compiled backend boundary supplies readiness, drain, snapshots, collection, and shutdown; it must own cleanup on cancellation. The outer sandbox must still own cleanup if the whole process is forcibly killed. In Linux the preflight checks a private evidence tree, exact plan/config/supervisor hashes, an existing empty leaf on cgroup v2, and that the supervisor is not in that leaf. It does not validate containment, permissions to place serving processes, the complete CPU quota hierarchy, or future worker placement. The adapter and reviewer remain responsible for their own independent validations.

## Build and record facts, not approval

With pinned Go 1.25.5, from this directory in a clean checkout (example for Linux amd64, with `OUT` an absolute path outside the repository):

```sh
GOTOOLCHAIN=local go test -count=1 ./...
GOTOOLCHAIN=local go vet ./...
GOTOOLCHAIN=local CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 \
  go build -trimpath -buildvcs=false -o "$OUT/gate72-supervisor-linux-amd64" .
GOTOOLCHAIN=local go run . --inspect-elf "$OUT/gate72-supervisor-linux-amd64"
```

The inspector reads the ELF and embedded Go metadata without executing the inspected file. Its JSON is tagged `unreviewed-supervisor-build-facts` and is **not** a `buildReceipt`. Pair it with `git rev-parse HEAD`, the checked source paths, target architecture, and the exact build command/toolchain. External commit identity must be recorded: `-buildvcs=false` deliberately does not embed it.

For each future serving worker, preserve the clean exact source ref, build recipe, dependency/lockfile and native library pins, executable SHA-256, actual invocation, and application entrypoint/module-tree SHA-256 inventory. Record the consumed files from the built tree, not just a Node runtime digest or source-only hashes. Hand those facts to the reviewer for the `reviewed-local-adapter-build` receipt described in the [adapter contract](../README.md). No receipt generator here can assert `buildAndEntrypointVerified`.

## Remaining before a run

- **Code:** select and review baseline source pins that do not include provider-refusal circumvention; build the three approved serving variants. Implement a compiled serving backend with authorized local-only fixture transport, independently witnessed mock writes and actual serving reads, policy/DB/IPC instrumentation, real drain, worker rosters, and bounded shutdown. Implement and review the separate pure/UDS replay executables; do not substitute HTTP measurements for replay. This branch does not change serving code or production transports.
- **Linux test host operator:** provide the reviewed disposable local sandbox and an already-arranged private cgroup leaf for just the serving workers, with the approved quota hierarchy and cleanup. Keep supervisor, mock, and sampler out of the leaf. No external egress, real credentials, or production state. Do not create or assign a cgroup through this command.
- **Independent reviewer:** validate the exact serving builds and entrypoints, the prearranged worker placement and OS isolation, the transport and instrumentation, and bind the plan/config hashes and all nine actual sandbox checks in `reviewed-local-adapter-sandbox`. Do not use this document or inspector output as approval.
- **Test:** keep previously captured intake and parity evidence private. Confirm compatibility with the final approved pins and only run the gate once all admission requirements are met. No `gate.py run` or performance results are supplied by this branch.
