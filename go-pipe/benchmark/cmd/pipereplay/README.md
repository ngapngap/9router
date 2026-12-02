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
- Both modes replay a byte stream with ordinary file/socket reads. Neither preserves captured upstream read boundaries or gaps; use separate fixture machinery to verify timing-sensitive semantics. `BenchmarkReplay` uses synthetic 200/3,000-*frame* workloads and reports Go's elapsed time, bytes, and allocations, not CPU/token or full-request performance. UDS setup and cleanup are included. This command cannot measure Node policy, request processing, persistence, or the production adapter, and its output alone is not acceptance evidence.
