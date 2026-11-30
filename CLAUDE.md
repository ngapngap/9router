# CLAUDE.md

Guidance for work on this repository's **source branch `slim`**. Published Docker `:latest` and npm releases are not evidence that slim changes have shipped.

## What this is

9Router is a local AI chat/coding gateway + Next.js dashboard. It retains `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, streaming/non-streaming, tool calls and vision input where the model supports it; core translators, RTK, combo/account fallback, OAuth/API-key credentials, refresh, quota/usage tracking and outbound proxy pools remain.

Exactly **16 built-in registries** remain: `autoclaw`, `cerebras`, `fireworks`, `glm-cn`, `glm`, `kilocode`, `kimi`, `kiro`, `nvidia`, `ollama`, `opencode-go`, `opencode-zen`, `opencode`, `openrouter`, `workbuddy-ai`, `workbuddy`. Dynamic OpenAI-compatible nodes (Chat Completions/Responses) and Anthropic-compatible nodes (Messages) remain separate from this fixed list. Generic translator formats are intentionally broader than the retained provider registry.

No browser automation/headless runtime, MITM, dedicated media/search APIs, SSO, tunnel, cloud sync, Headroom/PXPIPE or debug/playground pages are part of slim. Vision input inside chat is retained, not an image-generation API. Existing optional Caveman/Ponytail prompt hooks have not been removed.

Two independently versioned packages live here:
- Root [package.json](package.json), `9router-app` (private), builds the dashboard/gateway.
- The [CLI package](cli/package.json), published separately as `9router`, is the launcher/tray with its own build and dependencies. See [CLI README](cli/README.md).

Code areas: `src/` (Next app/dashboard/compat APIs), `open-sse/` (routing/translation engine), `cli/` (launcher), `tests/` (independent test package).

## Commands and runtime

Root and CLI require **Node ≥22.13.0**; [.nvmrc](.nvmrc) pins 22.23.4. From the repository root:

```bash
cp .env.example .env                     # set secrets + a safe DATA_DIR first
npm install
npm run dev -- --port 20128              # dev script defaults to 20127 without override
npm run build
PORT=20128 HOSTNAME=0.0.0.0 node .next/standalone/custom-server.js
npx eslint .
npm run cli:pack                         # builds CLI + npm pack; not a server test
```

- Production must use [custom-server.js](custom-server.js), including the standalone copy, to preserve trusted-peer/IP handling. Supply runtime secrets in the environment.
- Dashboard: `/dashboard`; compatibility API: `/v1`. The Docker runtime uses port 20128.
- Bun variants: `npm run dev:bun`, `build:bun`, `start:bun`.
- CLI development: `cd cli && npm run dev` (nodemon).
- Optional `wreq-js` is an installed-only native TLS transport for OpenCode, not a browser. Standalone packaging copies installed `wreq-js` and `@wreq-js` bindings; CLI consumers install the optional dependency for their own platform. The loader only reads deployed/operator-managed packages and never installs or downloads them at request time. Preserve the OS/CPU/libc-matching binding when packaging.

## Tests

[tests/package.json](tests/package.json) is an **independent ESM package**, not a root `npm test` script. Install root dependencies first, then the test dependencies when needed; never run installs concurrently.

```bash
npm install
cd tests && npm install
npx vitest run unit/slim-provider-membership.test.js unit/slim-executor-membership.test.js
npx vitest run unit/db-concurrent-init.test.js unit/db-driver-chain.test.js unit/db-null-byte-params.test.js --no-file-parallelism --testTimeout=60000
# Broad test discovery (includes historical/out-of-scope cases):
npx vitest run
```

[vitest.config.js](tests/vitest.config.js) resolves `open-sse`/`@/` aliases from the repo root. Select tests relevant to retained behavior; many historical tests still target removed providers/features. Do not restore a deleted runtime component solely to satisfy such a test, or weaken retained-runtime assertions to hide regressions. There is no fixed historical pass/fail count that describes slim.

The full-old-registry snapshots and `verify-*.mjs` scripts under `tests/__baseline__/` are **not portable slim gates**: provider/alias/OAuth membership intentionally changed, and the old no-regression report matcher assumes an `/app/` path. Use slim-focused contracts and inspect broad failures individually, distinguishing stale expectations from real regressions. `*.real.test.js` files make live provider calls: skip unless explicitly authorized with credentials. All DB checks must use isolated temporary `DATA_DIR`/SQLite files; never the real user database.

## Architecture and boundaries

Read [open-sse/AGENTS.md](open-sse/AGENTS.md) before changing the engine. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is historical upstream context, **not the slim runtime contract**; its provider, cloud/media and persistence descriptions can be stale. Consult current source and the [environment contract](.env.example).

Request flow:
`/v1/*` → [Next rewrites](next.config.mjs) → `src/app/api/v1/*` → [chat handler](src/sse/handlers/chat.js) (combo/account selection) → [chatCore](open-sse/handlers/chatCore.js) (format detection, translation, executor, retry/refresh) → `open-sse/translator/` + `open-sse/executors/` → client SSE/JSON. Responses also has a dedicated handler. Keep the app-side `src/sse/` and provider-agnostic `open-sse/` boundary deliberate.

### Translators and providers

- OpenAI is the intermediate format. An exact registered pair such as `claude:kiro` takes a direct route to avoid lossy double conversion (thinking, tool IDs, non-base64 images, `is_error`).
- Translators self-register with `register(from, to, reqFn, resFn)` at import time; new translators must be imported by [translator index](open-sse/translator/index.js).
- Keep constants in `open-sse/config/` and `open-sse/translator/schema/`; never scatter model, role or block strings.
- One file per retained provider; the generated [registry index](open-sse/providers/registry/index.js) must match the explicit slim set. Adding a provider is a scope change, not a reason to restore all upstream registries. Generic compatible nodes need no specialized executor.
- Shared legacy-format translators can remain without a matching provider executor/registry. Kiro EventStream and other binary/protobuf protocol parsing belongs in the corresponding executor, not the OpenAI bridge.

### Persistence

State and usage are SQLite-backed under `src/lib/db/`, not `db.json`/`usage.json`. [localDb.js](src/lib/localDb.js) and [usageDb.js](src/lib/usageDb.js) are compatibility re-exports; new entity code belongs in `src/lib/db/repos/` via [db index](src/lib/db/index.js), schema/migrations in `src/lib/db/migrations/`. [paths.js](src/lib/db/paths.js) resolves `DATA_DIR`, else `~/.9router/`.

[driver.js](src/lib/db/driver.js) uses Bun `bun:sqlite`, or Node optional `better-sqlite3` → built-in `node:sqlite`; Node ≥24 skips `better-sqlite3` to avoid a native crash. Node ≥22.13 makes SQLite flag-free (API introduced in 22.5). There is **no SQL.js/pure-JS fallback**. Adapter initialization is async; CRUD/transactions stay synchronous. Preserve parameter/NUL sanitization, bounded initialization contention handling and concurrent-process safety.

### RTK

RTK compresses tool results in place. It is **fail-open**: errors must not break the request; skip `is_error`/`status:"error"` results to preserve traces. Keep the request-level `X-9Router-Token-Saver: off` bypass. Headroom/PXPIPE is not part of this pipeline.

## Security and conventions

- Plain JavaScript; engine/app modules use ESM, CLI/custom-server use their existing CommonJS style. `@/*` aliases resolve to `src/*` via [jsconfig.json](jsconfig.json).
- [custom-server.js](custom-server.js) derives client IP from the TCP peer, removes spoofed forwarding/internal peer headers and trusts forwarded IP only from a loopback reverse proxy. The proxy must overwrite client-supplied forwarding headers. Preserve this when changing request/IP/rate-limit code; bare `next start`/`next dev` does not provide the production wrapper's peer proof.
- Set `JWT_SECRET`, `INITIAL_PASSWORD` (never default `123456`), `API_KEY_SECRET`, `MACHINE_ID_SALT` per [.env.example](.env.example). Preserve dashboard auth/API-key checks; never log, commit or expose credentials, DBs or backups. Configure secure cookies/API-key enforcement for public HTTPS deployments.
- **Security-first reviews:** audit authentication, credential/token storage and leaks, header manipulation and SSRF before functional logic. Include explicit security notes in change/review reports.
- Tests use temporary data only; take backups before real migrations. Do not deploy, restart or publish without authorization.
- Root and CLI versions are independent; changes are recorded in [CHANGELOG.md](CHANGELOG.md). Conventional Commits: `fix(translator): …`, `feat(...): …`.
