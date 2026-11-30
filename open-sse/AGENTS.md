# open-sse — slim engine

Provider-agnostic chat/coding engine for the `slim` source branch: Chat Completions, Anthropic Messages and OpenAI Responses, streaming/JSON, tool calls and vision input where upstream supports it. It is not a media-generation, audio, embedding or search service.

## Runtime boundary

The fixed [registry index](<providers/registry/index.js>) contains exactly 16 providers: `autoclaw`, `cerebras`, `fireworks`, `glm-cn`, `glm`, `kilocode`, `kimi`, `kiro`, `nvidia`, `ollama`, `opencode-go`, `opencode-zen`, `opencode`, `openrouter`, `workbuddy-ai`, `workbuddy`. Dynamic OpenAI-compatible (chat/responses) and Anthropic-compatible (messages) nodes are additional user-configured endpoints, not more built-in registries.

Core translators, RTK, model/combo/account fallback, OAuth/API-key credentials and refresh, quota/usage and outbound proxy pools remain. Shared formats for removed providers intentionally remain reusable; a translator or client format is **not** evidence of a retained provider registry/executor.

No browser/headless or MITM runtime, dedicated media/search endpoints, SSO, tunnel, cloud sync, Headroom/PXPIPE or debug/playground pages are part of slim. Optional Caveman/Ponytail prompt hooks still exist; do not describe them as removed or restore unrelated runtime features for historical tests.

## Request lifecycle

App-side `src/sse/` selects combo/account credentials, then [chatCore](<handlers/chatCore.js>) resolves the model, detects the source format, runs [request translation](<translator/index.js>), RTK and optional prompt hooks, dispatches through [getExecutor](<executors/index.js>), and translates the upstream stream/JSON into the client's format. [responsesHandler](<handlers/responsesHandler.js>) handles Responses-specific transport. Preserve streaming, tool IDs, thinking, usage and image inputs across both paths.

RTK normally runs after translation; the shared legacy Cursor path runs it before translation because that translator changes tool-result shapes. Follow current source ordering rather than assuming all formats can be rearranged. Keep request-level `X-9Router-Token-Saver: off` behavior and never double-compress retries.

## Directory map

- `config/` — constants, provider model aliases, runtime limits; [providers.js](<config/providers.js>) re-exports the retained runtime registry config.
- `providers/` — registry definitions, capability/pricing helpers; [index.js](<providers/index.js>) builds `PROVIDERS`.
- `executors/` — custom upstream protocols, [BaseExecutor](<executors/base.js>) and [DefaultExecutor](<executors/default.js>); OpenAI-compatible providers fall back to the default executor.
- `translator/` — request/response converters, shared concerns/schema/formats, static registration [entrypoint](<translator/index.js>).
- `handlers/` — chat and Responses cores; `handlers/chatCore/` handles streaming, non-streaming and SSE-to-JSON.
- `rtk/` — tool-result compression, per-tool filters/autodetection and optional prompt hooks; no external Headroom compressor.
- `transformer/` — response/stream conversions.
- `services/` — model/provider selection, combo/account fallback, credential/refresh deduplication, usage adapters and retained model discovery.
- `shared/`, `utils/` — protocol/auth/identity helpers, streams, errors, session management, proxy/TLS transport and shared legacy format utilities. Presence of a helper does not enable its old provider.

## Conventions and changes

- Config-driven, DRY, camelCase. Keep constants/models/role and block strings in `config/` + `translator/schema/`, not scattered literals.
- Translation pivots through OpenAI unless an exact `source:target` pair is registered (for example `claude:kiro`). Prefer direct routes for fragile thinking, non-base64 images, tool IDs and `is_error` semantics.
- Translators self-register with `register(from, to, reqFn, resFn)` at import time. New converters must be imported by [translator index](<translator/index.js>); reuse schema/concerns instead of duplicating parsers.
- Prefer a dynamic compatible node for a standard custom endpoint. A new built-in provider is an explicit slim scope change: use [REGISTRY_TEMPLATE](<providers/REGISTRY_TEMPLATE.js>), update models and regenerate the static registry import list deliberately. Do not regenerate the full upstream provider set.
- Add a specialized executor only for a non-standard upstream: subclass `BaseExecutor`, register in [executor index](<executors/index.js>); default execution handles standard compatible APIs. Keep Kiro EventStream and other binary/protobuf parsing in executors rather than lossy format bridges.

## Native runtime and safety

Root/CLI Node floor is **≥22.13.0**. SQLite uses native adapters (Bun `bun:sqlite`, or optional `better-sqlite3` → `node:sqlite`, with the Node ≥24 native-addon guard); no SQL.js fallback. Keep DB work in the app persistence layer, not this engine.

[The optional loader](<services/lazyRuntime.js>) resolves installed `wreq-js` for OpenCode TLS, or an existing operator-managed runtime directory. It **never installs/downloads packages or browsers**. Packaging must include the OS/CPU/libc-matching `@wreq-js` native binding; do not replace an installed-only loader with request-time installation or a browser fallback.

- RTK mutates tool-result content in place and is **fail-open**: errors must not break routing. Skip `is_error`/`status:"error"` tool results to preserve traces.
- Preserve credential/token redaction, refresh deduplication, proxy-pool behavior and SSRF safeguards. Never log auth secrets or trust arbitrary forwarded IP headers; the app's [production wrapper](<../custom-server.js>) enforces trusted-peer handling.
- Follow [root testing/security guidance](<../CLAUDE.md>). Test retained runtime contracts with mocked upstreams and temporary databases only. Historical full-registry baselines are intentionally not portable slim gates; shared translators remain valid even when their old provider tests are out of scope. Live network, deployment and publish actions require explicit authorization.
