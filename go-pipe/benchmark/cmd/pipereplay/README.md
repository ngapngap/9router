# Local `pipereplay` command

This command runs the standalone Go response pipeline on a **local** upstream SSE fixture. `pure` connects the fixture reader directly to the pipeline. `uds` sends the upstream bytes into, and receives the emitted SSE bytes out of, one AF_UNIX stream socket created in a private temporary directory. It closes the listener after admitting its one local client. The UDS result/error and pipe stats stay out-of-band; this is not the production IPC protocol.

From the benchmark module, using an already built command:

```sh
pipereplay -mode pure -route autoclaw-direct -input ./upstream.sse -output ./pure.sse -stats ./pure.json
pipereplay -mode uds -route autoclaw-direct -input ./upstream.sse -output ./uds.sse -stats ./uds.json -coalesce 3ms
pipereplay -mode uds -route chat-responses -input ./chat.sse -request ./request.json -output ./responses.sse -stats ./responses.json
```

- If `-output` is omitted, stdout carries only SSE. `-stats` writes terminal metadata to a separate JSON file; a detected queue refusal is reported there and commits no SSE. A replay I/O or pipeline error exits nonzero; some SSE may already have been written, and available pipe stats are still written separately if requested. Use distinct paths, including distinct underlying files when using links.
- `-mode` defaults to `pure` and `-coalesce` defaults to `0`. Keep the options equal when comparing pure vs. UDS; `3ms` is an explicit coalescing experiment. UDS requires OS/filesystem support for local AF_UNIX sockets and a temporary directory path short enough for the OS socket-address limit. No TCP fallback is used.
- `-request` extracts only request length and names of custom tools. The UTF-16 length of compact JSON approximates the length of Node's serialized request for noncanonical JSON; the request is not replayed, routed, logged, or sent over the socket.
- With raw `-input`, both modes replay a byte stream with ordinary file/socket reads and do not preserve captured upstream read boundaries or gaps. Use verified segmented mode below to preserve byte boundaries. `BenchmarkReplay` uses synthetic 200/3,000-*frame* workloads and reports Go's elapsed time, bytes, and allocations, not CPU/token or full-request performance. UDS setup and cleanup are included. This command cannot measure Node policy, request processing, persistence, or the production adapter, and its output alone is not acceptance evidence.

## Verified segmented replay

Use a reviewed fixture manifest and independently captured post-P1 Node golden report. The worker loads only bounded local artifacts, uses the manifest's route, request data and exact chunk sidecar, and compares observed status, ordered SSE events, truncation and unbuffered usage with the selected golden. All referenced bytes must match their descriptors. Do not put private captures or reports in Git.

```sh
pipereplay -mode uds -coalesce 3ms \
  -manifest "$FIXTURES/manifest.json" -manifest-sha256 "$FIXTURE_SHA256" \
  -golden "$GOLDENS/goldens.json" -golden-sha256 "$GOLDEN_SHA256" \
  -case autoclaw-direct-redacted-3000 -replay-evidence "$PRIVATE_RESULTS/replay.json"
```

Use `-mode pure` for the in-process comparison. Reports distinguish fully consumed sidecar segments from actual `Read`/`Write` call sizes: a small pipeline buffer or a short socket read can split a segment, but reads never cross one. UDS writes the raw fixture bytes and bounds reads on the receiving end; an AF_UNIX stream does not preserve write boundaries by itself. Reports retain actual ingress byte hashes and, for UDS, client-side socket reads of the resulting SSE. A 429 can finish early and report only the segments actually consumed; some systems may instead return a socket reset on early close, in which case no success report is emitted. A successful 200 requires complete segment and byte coverage. No inter-segment delays are synthesized. TTFT is from the worker's monotonic clock to receipt of the first complete SSE content or tool-argument event; it is null when no such event is observed. Neither the input data nor client SSE is emitted in verified mode; the JSON report contains usage and queue metadata and must stay private.

This is a one-request process and a response-only diagnostic. Tests use synthetic data and do not replace the review of the Node capture, approval, isolation, or measurement. See [the offline gate component collector](../../measure/replay/README.md) for optional gate job binding and the remaining prerequisites.

## Persistent synthetic worker protocol

Add `-worker` to the verified invocation above and omit `-replay-evidence`. Set `-case` to a **synthetic HTTP-200 fixture**; the worker rejects any other declared origin or outcome before readiness. It reads and pins the artifacts once at startup and fixes the transport and coalescing window for its lifetime. No input paths, upstream addresses, policy commands, job IDs or evidence files may be supplied over stdio. Use only synthetic bytes in a private read-only staging tree; the manifest's origin label does not prove provenance.

Use dedicated pipes and a trusted local controller. Stdout is framed protocol data only, and diagnostics are on stderr. Each frame is a four-byte unsigned big-endian payload length followed by one UTF-8 JSON object. Commands are limited to 1,024 bytes, replies to 8 MiB; there is no request body. The worker sends an initial `seq:0, op:"ready"` reply with its fixed `binding` (transport, case, coalescing and input/oracle hashes). Then send one command at a time and read its full reply before proceeding:

| Command `op` | Additional fields | Resulting `phase` |
| --- | --- | --- |
| `warmup-start` | `count`: 1–8192 | `warmup` |
| `replay` | none | `warmup` (one completed warm-up) |
| `warmup-drain` | none | `warmup-drained` (requires exact warm-up count) |
| `measure-start` | `count`: 1–8192 | `measure` |
| `replay` | none | `measure` (one completed replay) |
| `measure-drain` | none | `measure-drained` (requires exact measure count) |
| `shutdown` | none | `closed`, then process exit |

Each command has only `op`, a consecutive integer `seq` (starting at 1), and `count` where listed. For example, the first payload can be `{"seq":1,"op":"warmup-start","count":2}`. Replies echo `seq` and `op` and include `version:1`, `kind:"persistent-synthetic-replay-not-gate-evidence"`, `phase`, and phase-local `expected` and `completed` counts. Only `replay` replies carry a `report`: the actual one-shot replay facts with the request ID `seq-N`, scoped by the enclosing phase. There is no error reply or recovery after malformed input, unexpected EOF, an invalid transition, a short write or replay failure: the process exits nonzero. A replay gets a 30-second context deadline; controllers should enforce their own session and stdio deadlines and terminate stalled workers. This worker is serial, not a concurrency or isolation demonstration.

A drain acknowledgment means every requested replay in that phase returned and its response was written; it does not witness drained accounting, runtime quiescence, a CPU measurement window, or approval. UDS creates and tears down a private one-peer AF_UNIX socket for each replay. There is no network listener exposed to the controller, and both socket endpoints remain within the same worker process. The persistent protocol does not integrate with the gate or with the offline collector's job-bound one-shot report format.

### Split-PID AF_UNIX diagnostics

Add `-split-pid` to `-worker -mode uds` to launch the serving pipeline in a separate process for the entire session. The executable starts a fixed internal entrypoint of itself using `os.Executable`; there is no executable path, shell command, or endpoint in controller input. A private temporary socket admits exactly one connection and unlinks its listener before carrying fixture data. The peers authenticate with a fresh key transferred over the child's inherited bootstrap pipe and nonce-based HMAC proofs. The socket directory must be local, access-restricted and short enough for AF_UNIX; there is no TCP fallback.

The outer protocol remains the same. Ready includes `binding.processes` with distinct client and serving PIDs. Each successful replay reports the same PID pair, the serving sequence, actual producer write and pipeline read sizes and hashes, and independently observed SSE bytes on both sides. The serving process consumes the ingress bytes from the socket and streams its SSE back over it. Its response frames are bounded and separate from its terminal report. Client TTFT is measured on the received SSE; framing and writes are diagnostic overhead, not production IPC. A mismatch, timeout or transport failure invalidates the session; shutdown waits for an acknowledgment and a clean exit of the serving process, both with deadlines. Ordinary controller disconnect or cancellation triggers cleanup. A forcibly killed parent cannot guarantee temporary-directory removal; run only in a disposable isolated workspace.

The split mode remains synthetic-only, serial, and **not gate evidence**. Distinct PIDs and private transport do not attest to worker placement, CPU/client exclusion, egress restrictions, or benchmark readiness. No cgroup changes or gate integration are provided.
