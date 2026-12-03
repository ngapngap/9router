# Run the public synthetic replay offline

From the repository root on Linux or WSL, with Python 3.11+ and an existing local Go toolchain (Go 1.22+):

```sh
python3 go-pipe/benchmark/measure/replay/run-offline.py \
  --output "$HOME/pipereplay-offline-001"
```

The output directory must not exist. Use a private, local filesystem that enforces `0700` permissions (e.g. the WSL Linux filesystem, not a default Windows-mounted drive), and an already trusted local checkout/toolchain. The runner builds only the standard-library Go command with toolchain fetching, proxies, checksum services, and VCS downloads disabled. It never installs anything. Alternatively supply a trusted, already-built native Linux ELF64 worker and its independently verified SHA-256:

```sh
python3 go-pipe/benchmark/measure/replay/run-offline.py \
  --output "$HOME/pipereplay-offline-002" \
  --worker "$TRUSTED_WORKER" --worker-sha256 "$WORKER_SHA256" \
  --warmup 4 --requests 20 --coalesce-us 3000
```

The ELF should come from this source version (including the split-worker shutdown fix). Its digest verifies file identity, not that it is trusted or sandboxed. The runner copies it into the private directory before launching it. To build the optional ELF beforehand from `go-pipe/benchmark`, using an already present Go compiler and `ABS_OUT` outside the source tree:

```sh
GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off CGO_ENABLED=0 \
  go build -mod=readonly -trimpath -buildvcs=false -o "$ABS_OUT/pipereplay" ./cmd/pipereplay
```

The script generates its own single public synthetic AutoClaw-shaped fixture, including a split UTF-8 codepoint, fixed mock token usage, and an independently constructed expected client byte stream. It accepts **no private inputs, credentials, endpoints, or approval files**. The synthetic expectation uses the existing worker's compatible golden envelope but has no Node capture, reviewer, or regression receipt. It cannot substitute for any of those artifacts.

The controller runs pure and split-PID AF_UNIX workers serially. Per mode it requires readiness against pinned input bytes, exact warm-up and measured counts and drains, stable process IDs, clean shutdown and matching semantic, byte, usage, and transfer observations. Split AF_UNIX runs additionally bind the independently observed ingress/egress transfers and the actual serving PID. `wall-diagnostics.json` is published only after both modes pass. A failure exits 2 and may leave private files (`*.stderr`, fixtures, staged binary, build cache) for inspection; use a new directory on retry. The AF_UNIX pathname lives under a short private `/tmp` directory which is cleaned up on ordinary exit.

**Diagnostics only.** Worker E2E/TTFT and controller command wall time include different work; neither is CPU time. Samples are serial, small, and unrepresentative of the real request mix, and the run is not an egress sandbox, audited build, CPU isolation proof, or gate run. Do not derive speedup thresholds or an approval from this report. No cgroup controls are touched. Use an already isolated disposable local environment and only trusted executables.

Run the Python unit tests with:

```sh
python3 -m unittest discover -s go-pipe/benchmark/measure/replay
```
