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
