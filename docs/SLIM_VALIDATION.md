# Slim source validation

Validated locally on branch `slim`, based on commit `ebd48509`, on 2026-11-30. This describes the source checkout, not a published release or the running container.

The validated source changes were committed as `dff00ce9` (retained providers/runtime), `66535f68` (native SQLite and installed optional transports), and `fa7237f1` (optional data-cleanup safety). Documentation is committed separately. No application-runtime changes followed the final successful build; the optional cleanup script was checked separately against temporary databases.

## Scope preserved

The retained registry contains exactly 16 providers: `autoclaw`, `cerebras`, `fireworks`, `glm-cn`, `glm`, `kilocode`, `kimi`, `kiro`, `nvidia`, `ollama`, `opencode-go`, `opencode-zen`, `opencode`, `openrouter`, `workbuddy-ai`, and `workbuddy`. Dynamic OpenAI-compatible Chat/Responses and Anthropic-compatible Messages nodes remain additional user-configured endpoints.

Core translators, chat vision input, streaming/JSON, tools, RTK, combo/account fallback, OAuth/API-key credentials and refresh, quota/usage, and outbound proxy pools remain. Optional Caveman/Ponytail prompt hooks and actively used runtime i18n remain. Dedicated media/search APIs, browser automation, MITM, SSO, tunnel/cloud sync, Headroom/PXPIPE, BasicChat, Skills, and the translator/console debug pages were removed.

## Verification results

| Check | Result | Boundary |
|---|---|---|
| Retained-runtime regression | 45 selected test files, **678/678 tests passed**, no skips | Mocked upstreams and temporary databases; JSON report saved during validation |
| Combined retained + final mixed suites | **68 selected test files, command exit 0** | Re-ran the 45-file group together with 13 provider/usage and 10 mixed-protocol files; no separate aggregate test count claimed |
| Additional shared translator/compatibility adaptations | 13 files, **189/189 passed**, no skips | Explicit synthetic descriptors preserve shared thinking, headers, context, reasoning, and wire contracts |
| Final provider/usage mixed suites | 13 files, **16/16 passed** | Preserves registry invariants, shared quota parsing, and model-scoped payment fallback |
| Final protocol mixed suites | 10 files, **61/61 passed** | Preserves envelope, combo, transport, dynamic-node auth/proxy, RTK, safety, and unknown-route guards |
| Cleanup script | 1 file, **3/3 passed** | Explicit temporary SQLite only: preserve `tokenrouter`, remove only named junk data, backup/rollback, refuse missing DB |
| Native SQLite concurrency/driver/NUL tests | **16/16 passed on Node 24.22.1 and Node 22.17.0** | Synchronized 16-process initialization, bounded contention, corruption rejection, native driver contracts |
| Full-driver concurrent migrations | Passed on both Node versions | Two temporary-DB writers, exact row count and integrity checks |
| Production build after final UI removal | **Exit 0**, Next.js 16.4.3 webpack, **94 static pages** | Seven native-SQLite workers, no SQLite-lock warnings; installed optional TLS binding copied to standalone |
| Whitespace/import inventory | `git diff --check` passed; no unresolved local source imports in the inspected closure | No ignored data or secrets force-added |
| Documentation | Exact provider lists and 54 local links checked | Runtime requirements compared with root/CLI manifests |

Tests ran through the independent [test package](<../tests/package.json>) with the [Vitest configuration](<../tests/vitest.config.js>). The combined run used `--maxWorkers=1 --testTimeout=20000`. Migration and filesystem-backed cleanup fixtures can exceed the default five-second timeout; those passing results do not imply that the default timeout passes on this host.

Representative commands, from the repository root:

```bash
./tests/node_modules/.bin/vitest run --config tests/vitest.config.js \
  --maxWorkers=1 --testTimeout=20000 \
  tests/unit/slim-provider-membership.test.js \
  tests/unit/slim-executor-membership.test.js \
  tests/unit/retained-refresh-proxy.test.js \
  tests/unit/app-token-refresh-proxy.test.js \
  tests/unit/slim-cleanup-script.test.js

./tests/node_modules/.bin/vitest run --config tests/vitest.config.js \
  --no-file-parallelism --testTimeout=60000 \
  tests/unit/db-concurrent-init.test.js \
  tests/unit/db-driver-chain.test.js \
  tests/unit/db-null-byte-params.test.js

BUILD_DATA=$(mktemp -d /tmp/9router-slim-build.XXXXXX)
DATA_DIR="$BUILD_DATA" MODEL_CATALOG_SYNC=off DISABLE_POINTS_RECHECK=1 \
  NEXT_TELEMETRY_DISABLED=1 npm run build

git diff --check
```

The build did not start a server. Model sync and the background points checker were disabled; its `DATA_DIR` was temporary. The cleanup regression supplies an explicit fixture DB; the cleanup script was **not** run against user data.

## Security review

Scoped static review found no concrete slim-introduced blocker in the reviewed provider API, serializer, OAuth, proxy, and guard paths. It checked own-property membership validation, nested credential/proxy-userinfo redaction, server-held bounded device sessions, state/PKCE, Kiro region/endpoint validation, and strict proxy behavior. Tests cover public usage identifiers without raw API keys, distinct keys with identical display masks, and persisted-secret preservation.

The [trusted-peer production wrapper](<../custom-server.js>), [dashboard guard](<../src/dashboardGuard.js>), and existing API-key checks remain. Refresh paths propagate connection proxy settings without direct replay on a strict proxy failure. Optional `wreq-js` is installed-only; request handling does not install packages or download browsers. This review is **not** a general security certification. Production secrets and public HTTPS settings still require operator configuration.

## Historical baselines and known limits

- The earlier broad offline run, before final retired-test cleanup and mixed-suite adaptations, reported **3,308 passed / 275 failed out of 3,583 tests**. It included removed-provider collection failures and known normalization expectations. The complete historical suite was **not rerun** after the final adaptations; only the focused groups above are claimed green.
- The four translator normalization expectations remain recorded in [known-fails](<../tests/__baseline__/known-fails.txt#L16-L19>). Historical baseline files were not rewritten to manufacture a pass.
- Changed-JavaScript ESLint reported **seven errors and 13 warnings**, all seven errors matched to pre-existing issues in the combos/provider pages, ConnectionsCard, and EditConnectionModal. Newly introduced OAuth UI/test lint errors were fixed; scoped checks passed. Repository-wide lint is **not** claimed green.
- Unmodified full-registry provider/alias/OAuth baseline scripts returned nonzero because their old membership/export contracts no longer describe slim. Supplemental reconciliation found no unexpected retained-provider differences: 12/13 intersecting historical configs matched; GLM's additional `startPlan` was intentional. Retained aliases/model keys and five Kiro/Kimi OAuth URL/client-ID values matched. The OAuth script also imports a removed historical export, so its failure is not itself evidence of endpoint drift.
- The installed `better-sqlite3` binary is ABI-incompatible with Node 22 on this host. Native `node:sqlite` fallback passed; Node 24 retains its existing native-addon crash guard. Bun's driver path was mocked, not executed on an installed Bun runtime.
- No fresh dependency install, Docker image build/size measurement, CLI publish, or browser interaction test was performed. Source production build and packaging-unit tests do not prove every deployment platform's optional native binding.

## Work deliberately left unverified

1. **Exact eight-model catalog pruning (plan step 13): deferred.** Available persisted usage ends on 2026-11-11, while the plan cites observations through 2026-11-29 and does not enumerate all eight IDs. Deleting models based on guesses could remove a used model. Generic catalog support and the retained model set were preserved.
2. **Live completion smoke: not run.** Port 20128 serves the pre-existing image, not this checkout. A successful request there would not validate slim. No deployment/restart or live provider credentials were used.
3. **Real-data cleanup: not applied in this closeout.** The opt-in script now preserves the explicitly used `tokenrouter` node and has temporary-DB regression coverage; backups and a separate authorized operation are required for user data.

All source commits belong on `slim`, never `main`/`master`. No push or deployment was performed during this validation closeout.


## GĐ0a gate #69 — FAIL (2026-12-02)

Source candidate `f7bddc8682d05b055b0989bc150e81a7f1d360d0` contains exactly one commit for each issue #37–#68. Comparison baseline: `16146cb35431dea938fc5e24859f56ae2f6b5b31`. This gate ran in an isolated Windows worktree with mock loopback upstreams and temporary SQLite data; no production credentials, push, publish, or deployment. Do not promote or start GĐ1 on this evidence.

| Check | Evidence |
|---|---|
| Membership and focused regressions | Exact **17 static providers / 9 specialized executors**. Candidate focused Codex, proxy, AutoClaw replay and attempt refresh, raw DB/cost vs wire usage, and pending/batch cases passed. Separate `node --test` for `pricing-repo-cache`, `better-sqlite-lifecycle`, `node-sqlite-lifecycle`, and `custom-server-h2c`: **6/6**. |
| Full tracked unit suite | Vitest `run unit --maxWorkers=1 --testTimeout=60000`: baseline **2,697 passed / 15 failed / 24 skipped / 1 todo** (283 files); candidate **2,809 / 16 / 24 / 1** (304 files). New failure: `force-stream-config.test.js` expects the former four forced-stream providers; regular Codex is the fifth, while compact still returns JSON. No newly skipped or missing cases. Baseline Windows teardown/path and historical test failures are not counted as new passes. |
| Standalone build | `npm run build`: **PASS**, Node 24.12.0 / Next 16.4.6 webpack, **96 pages**, with isolated home/data. No `SQLITE_BUSY` observed in the recorded test/build/smoke logs. |
| Equal-token mock smoke | **FAIL:** candidate made 14 successful upstream completions but persisted **10/14** usage rows. Baseline persisted 14/14 once and **13/14** on repeat. Legacy timestamp/provider/model/account/key/token-count dedup conflates distinct attempts completed in the same millisecond. A deterministic SQLite diagnostic with two distinct attempts plus a replay confirms only one row survives. |
| Distinct-token control and source switchback | Diagnostic control only: **14/14** history rows; mock health/auth/models/JSON/SSE, PKCE S256, strict relay refresh and rotation passed. Graceful shutdown persisted **16/16** after the final request (fixture emits the SIGTERM event inside the owned Windows process). Baseline standalone source switchback succeeded in one isolated run; this does not replace the failing equal-token smoke. |
| Container A/B and digest rollback | **NOT RUN:** no installed container runtime was found in the available Windows or WSL environment. The planned temporary `20129:20128` mapping and immutable digest/config rollback still need a sanctioned container host. |

Before re-running #69, preserve the exact forced-stream assertion while updating it for regular Codex, fix usage dedup so distinct attempts with identical usage are both recorded and a replay counts only once, then repeat equal-token smoke and the independent suite/build. The raw Node adapter remains off. Source switchback is not an image rollback.

## Live-upstream gate #73 — OPEN (2026-12-03)

This is a documentation-only record of test-team observations from the [initial live report](https://github.com/ngapngap/9router/issues/73#issuecomment-7375225526) and the [refresh and queue follow-up](https://github.com/ngapngap/9router/issues/73#issuecomment-7377731696). The docs branch is based on the approved #69 candidate `89ff43ddf3acae0d753492217df8c3fcf93a8190`; it is not the revision that produced the reported live results. No upstream tests were rerun for this update, and no merge or promotion is implied.

| Live evidence | Slim test candidate | Master control |
|---|---|---|
| Errors / HTTP 406 | Initial run: **15/35 HTTP 406**. Repeat at `b2cc45312c1f3b69338e63b8be0c906e18b05878`: **35/35 successful, no HTTP 406**; separate regression report: **48/48**. | `0.5.124`: corresponding prompt control returned HTTP 200. No matched corpus or aggregate error rate reported. |
| Time to first token (TTFT) | Reported ~0.6–1.1 s for short requests and ~4.5–9.7 s for ~600 KB requests. | No comparable TTFT reported. |

- **Real refresh criterion met, as reported:** on a disposable instance with a copied account, the test team set the stored expiry five minutes in the past. The live flow observed HTTP 401, then refreshed and persisted the new credentials with expiry about 24 hours later. The new access token worked on a subsequent request (HTTP 200). This meets the criterion of at least one refresh and a working new token. The follow-up does not independently identify a source SHA.
- **Queue `810003` not reproduced, not a PASS:** bursts of 12 and then 20 concurrent requests with ~630 KB bodies all returned HTTP 200 (4.2–11.7 s end-to-end). These runs do not establish why the vendor queue occurs. Passive production observation instead of blocking this gate is a proposal pending owner acceptance, not an approved waiver or authorization to generate production traffic.
- **Still missing for gate closure:** evidence of the required 50–100 short requests, ~2.3 MB Claude Code case and historical-406 corpus coverage; a matched master comparison for error rate and TTFT; and evidence of one-time test-account lock/quota controls and production isolation. The team reports that production was untouched, but a disposable instance and a copied account do not by themselves demonstrate those controls.

[#73](https://github.com/ngapngap/9router/issues/73) remains open. This record does not approve deployment.
