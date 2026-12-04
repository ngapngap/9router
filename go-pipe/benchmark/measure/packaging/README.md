# ARM64 Node benchmark packaging (tooling only)

No clean, approved serving pins or ARM64 benchmark packages are supplied. Keep slim and coalesced GĐ0a as separate source artifacts; do not build the historical whole trees for this benchmark:

| Role | Historical reference, **not approved for building** |
|---|---|
| Slim, uncoalesced comparison in #69 | `16146cb35431dea938fc5e24859f56ae2f6b5b31` |
| GĐ0a source candidate in #69 | `89ff43ddf3acae0d753492217df8c3fcf93a8190` |
| Post-P1 Node DONE oracle for #70/#72 | `15e4e8d74f571d433b42c2b8ce4c128e43235f31`; relative to the #69 GĐ0a source the only changes in `src`, `open-sse`, Docker and package paths are the DONE correction in `open-sse/utils/stream.js`; this is **not a coalescing commit** |

All three histories include excluded revisions `c22b6084`, `e96dc377`, and `ce060c79`. Neither `b2cc4531` nor unverifiable `b98c3034` is an acceptable alternative. Clean Git status does not vet behavior. A new exact pair requires separate review of source and inherited changes, not just detaching HEAD, tagging, or omitting a path from the build context.

## Coalescing design

[`response-coalescer.mjs`](response-coalescer.mjs) is an optional terminal SSE body transform for a separately reviewed benchmark serving entrypoint. It neither obtains nor connects to an upstream, and is not imported by the app. Apply only after the application has performed request/route handling, provider parsing/translation, and serialized its normal response. Use only the outbound Node benchmark for `gdoa-coalesced`; slim keeps `windowUs=0`. The API takes the exact reviewed integer window in µs (maximum 3000; zero returns the original response). It forwards the first nonempty chunk immediately, otherwise batches consecutive serialized bytes until the monotonic deadline or 32 KiB, and flushes at EOF; 4 MiB is the process-local cap on actively filling batch buffers, not on downstream/network buffering. Node timer granularity and scheduling can delay the deadline in practice: measure TTFT and actual write segmentation under load. With no downstream demand it does not pull ahead except for one read racing a timer; cancellation propagates to the original body. It never parses, inserts, rewrites or removes SSE bytes, and skips non-200, non-SSE, compressed and fixed-length responses. Headers/status are copied. A test pass alone does not prove fewer actual HTTP/socket writes or prove an application's parity.

## Later: record package facts after independent source review

1. Stage separate exact, vetted immutable source snapshots with full Git histories. Record source/tree IDs and the intended build scope. Source checkouts should have no local changes, including ignored artifacts. Build in separate disposable Linux ARM64 directories (or independently approved native ARM64 builder). Do not use the Windows checkout as a build witness.
2. Freeze the exact base image/index and platform-specific digest, build recipe digest, compiler/libc/Node/package-manager versions, native toolchain, and transitive dependency inputs (integrity hashes, including OS package inputs). The historical Dockerfile uses a mutable base tag and unlocked resolution; a tag or `npm install` by itself is not a reproducibility recipe. Stage independently vetted dependency inputs before removing egress; build offline with no providers or real credentials. If inputs are unavailable, stop.
3. Stage an immutable manifest root per variant with the exact runnable entrypoint, Node runtime, JS and native module tree, frozen inputs document (containing the actual digests/toolchain/build argv), and any other reviewed build metadata. Use real binary artifacts; do not substitute platform labels or fabricated ELF. This deliberately simple collector only accepts materialized files/directories, not symlinks; if the builder output cannot be represented unambiguously, stop. Preserve dependency mode bits and keep these trees read-only while collecting. Retain full build log, native dependency/linker inspection, launch argv, and private provenance separately. Do not include secrets, provider state, private fixtures, or reviewer receipts in the staged tree.
4. From a separately reviewed tools checkout run the collector once per variant; keep stdout outside both immutable roots:

   ```sh
   python3 arm64_facts.py --variant slim --source /private/source/slim \
     --ref "$REVIEWED_SLIM_SHA" --stage /private/package/slim \
     --node bin/node --entrypoint app/custom-server.js \
     --frozen-inputs build/frozen-inputs.json > /private/facts/slim.json
   ```

   Repeat with `--variant gdoa-coalesced`, a **different** immutable source/ref and exact effective window metadata. Verify on the same inputs twice (or independently rebuilt outputs); compare the canonical fact files byte-for-byte. Differences require review, not an overwrite or a platform fallback. A success is deterministic file facts: hashes, modes, and AArch64 ELF header identities, not verification the binary is Linux-runnable, built from the named source, used by a worker, reproducible independently, or eligible as approval/evidence. Use external review to bind actual source through build to the staged and launched artifacts and to validate complete dependency/loader identity and native provenance. The tool does not touch the network, execute artifact files, start containers, or modify host configuration.
