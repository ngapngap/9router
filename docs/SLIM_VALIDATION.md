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

## GĐ0a gate #69 — source recheck, container gate blocked (2026-12-02)

Comparison baseline: `16146cb35431dea938fc5e24859f56ae2f6b5b31`. Integrated source/test candidate: `89ff43ddf3acae0d753492217df8c3fcf93a8190` (Codex assertion `9586ce9e`; usage identity `27668c18`; concurrency fixture `89ff43dd`). The initial retry exposed one new failure in the old unkeyed duplicate fixture. Its follow-up keeps exact row/aggregate assertions and explicitly exercises 100 distinct attempts with identical usage/timestamps and a concurrent replay of one attempt; the fixture closes its own SQLite adapter before teardown. No historical results above were altered.

| Check | Evidence |
|---|---|
| Membership and focused | Exact **17 static providers / 9 specialized executors**. Integrated Codex, compact JSON, and membership: **128/128**. Usage/concurrency and batch: **14/14** on the final candidate. |
| Full tracked unit comparison | Baseline **2,697 passed / 15 failed / 24 skipped / 1 todo** (283 files); candidate **2,815 / 15 / 24 / 1** (304 files). Both commands exited 1; assertion-identity comparison found **no new failing assertions, collection-only failures, or skips**, and no previously failing/skipped/todo assertion is missing. Ten formerly passing titles changed: two current fixes (Codex force-stream and usage replay) and eight already changed in the GĐ0a AutoClaw, Codex membership/OAuth and strict-proxy work. The full suite is not green. |
| Independent Node and standalone build | Node **24.12.0**; baseline h2c **1/1**, candidate h2c/SQLite lifecycle/pricing **6/6**. Isolated `npm run build`, Next **16.4.6** webpack: baseline **94**, candidate **96** static pages. Candidate build, independent Node results and standalone smoke ran at `27668c18f91188934e8b9ec323f4ecd16ab36e0f`; the final candidate differs only in `tests/unit/db-concurrent.test.js` (no runtime or build inputs changed). |
| Equal-token standalone smoke | **3/3 fresh runs**, each with **14/14** persisted identical-token completions (7 JSON + 7 SSE), plus health, missing/invalid API-key rejection, and models. PKCE S256 required a dashboard session; strict loopback relay exercised Codex refresh, compact JSON, and persisted credential rotation. Each run sent one additional request and confirmed **15/15** usage rows and **15/15** compatible observability details after graceful exit 0 (synthetic SIGTERM event in owned Windows process). This fixture's shutdown count is not the historical 16-completion fixture above. |
| Baseline source switchback | Fresh baseline standalone before and after candidate smoke, distinct-token diagnostic only: **14/14** initially and **15/15** after graceful exit in each run. No `SQLITE_BUSY` in the recorded baseline/candidate test, build or smoke logs. A source switchback is not an image rollback. |
| Container A/B and rollback | **NOT RUN.** No Docker, Podman or nerdctl CLI found on Windows or registered Ubuntu WSL; no explicitly configured `DOCKER_HOST`, `DOCKER_CONTEXT` or `CONTAINER_HOST`. The temporary loopback `127.0.0.1:20129` bind succeeded; no container was started. Still requires a sanctioned runtime/context and immutable baseline/candidate image digests to verify identity/config/behavior rollback on disposable data via `20129:20128`. |

Production write-path review: JSON, streaming and both forced-SSE-to-JSON branches carry the same UUID from `handleChatCore` through `saveUsageStats` to the SQLite queue. The queue retains that ID and does not automatically retry failed transactions; replay with that ID does not insert or add to daily/lifetime totals, even across batches. Distinct IDs insert independently. Legacy rows/imports have no available identity and stay NULL; low-level unkeyed writes append without inferred deduplication. The public history projection omits the internal ID.

The comparison used matching independently installed dependencies (Vitest **4.1.12**) and package-working-directory `tests`: `node node_modules/vitest/vitest.mjs run unit --config vitest.config.js --maxWorkers=1 --testTimeout=60000`. Test/build data and home directories were disposable; smoke used synthetic credentials and an offline loopback fixture. The raw Node adapter remains off. No production data or credentials, no push, publish, deployment, or GĐ1; **do not promote until the image and rollback checks pass**.

### Operator runbook — remaining image A/B and rollback (not executed)

**Prerequisites:** an approved local Docker Linux-engine context and platform, Bash, `curl`, `jq`, `sha256sum`, free loopback port `20129`, and a disposable, fixture-only upstream/strict relay on an isolated Docker network. Confirm `docker context show`, `docker version`, `docker info`, and `docker buildx version` first. Stop on missing access or port conflict; never use `20128` on the host, the production Compose file, `.env`, `$HOME/.9router`, live credentials, or a production volume. Deny runtime Internet egress and confirm the host can reach the published loopback port on the isolated network. Prepare two identical copies of a synthetic baseline SQLite fixture (`data/db/data.sqlite`), including mock routing, auth, request observability, and candidate Codex relay data; preserve the initial baseline copy for rollback. Validate the fixture and mock from the isolated network before using them as evidence.

1. **Acquire and pin A/B.** A is `16146cb35431dea938fc5e24859f56ae2f6b5b31`; B is `89ff43ddf3acae0d753492217df8c3fcf93a8190`. The [fork workflow](../.github/workflows/docker-master.yml) publishes `slim-sha-<commit>` tags, but a tag is only for discovery. Obtain approved **platform-specific** `repo@sha256:...` references and record their revision labels, platform, manifest digests, and local config IDs. Use `docker buildx imagetools inspect <approved-ref>` to identify the platform manifest, then explicitly pull/run that digest on the selected platform. If no registry artifacts exist, [the repository supports local Docker builds](../DOCKER.md#build-image-locally-test): use clean detached checkouts, the same native platform and pinned base image (`NODE_IMAGE`), and `docker build --platform "$PLATFORM" --build-arg "NODE_IMAGE=$NODE_REF" --build-arg "APP_VERSION=dev-$REV" --label "org.opencontainers.image.revision=$REV" -t "9router-gate69:$REV" .` in each checkout. Local image IDs can be used for diagnostic A/B only; without verified platform manifest digests do not close the immutable-digest gate. Do not push or publish to obtain the refs as part of this runbook.
2. **Hold configuration fixed.** Use a unique container name, a dedicated fixture network, and one fixed absolute disposable data mount path. Use a single reviewed `FIXTURE_ENV` file containing synthetic `JWT_SECRET`/`INITIAL_PASSWORD` plus `DATA_DIR=/app/data`, `PORT=20128`, `HOSTNAME=0.0.0.0`, `MODEL_CATALOG_SYNC=off`, `DISABLE_BACKGROUND_TOKEN_REFRESH=1`, `DISABLE_POINTS_RECHECK=1`, and `NEXT_TELEMETRY_DISABLED=1`. Confirm that the fixture enables API-key enforcement and request detail logging. Fingerprint the env file without publishing its contents. Verify that `docker port` shows `127.0.0.1:20129`, the mount source is the fixture path, and no unreviewed mounts or environment overrides are present.

   ```bash
   # NAME, PLATFORM, FIXTURE_NET, FIXTURE_DATA, FIXTURE_ENV, and EVIDENCE point only to disposable resources.
   # REF is the selected repo@sha256:... value; REV is its expected full Git commit.
   set -euo pipefail
   umask 077
   [[ "$REF" =~ @sha256:[0-9a-f]{64}$ ]]
   test -d "$FIXTURE_DATA" && test -f "$FIXTURE_ENV" && test -d "$EVIDENCE"
   sha256sum "$FIXTURE_ENV" > "$EVIDENCE/env.sha256"
   docker pull --platform "$PLATFORM" "$REF"
   EXPECTED_ID=$(docker image inspect --format '{{.Id}}' "$REF")
   test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$REF")" = "$REV"
   docker run --pull=never --detach --name "$NAME" --platform "$PLATFORM" \
     --network "$FIXTURE_NET" --publish 127.0.0.1:20129:20128 \
     --mount "type=bind,source=$FIXTURE_DATA,target=/app/data" --env-file "$FIXTURE_ENV" "$REF"
   test "$(docker inspect --format '{{.Image}}' "$NAME")" = "$EXPECTED_ID"
   test "$(docker inspect --format '{{.Config.Image}}' "$NAME")" = "$REF"
   test "$(docker port "$NAME" 20128/tcp)" = '127.0.0.1:20129'
   # Once ready, require HTTP success and a JSON boolean ok=true:
   curl -fsS --max-time 5 http://127.0.0.1:20129/api/health | jq -e '.ok == true'
   # Run once per phase (A, B, rollback), writing to a different restricted evidence directory:
   docker inspect "$NAME" | jq -S '.[0] | {Entrypoint:.Config.Entrypoint,Cmd:.Config.Cmd,Env:(.Config.Env|sort),Mounts,Ports:.HostConfig.PortBindings,Network:.HostConfig.NetworkMode,Restart:.HostConfig.RestartPolicy}' > "$EVIDENCE/container-config.json"
   ```

3. **Run A → B → A on the same published port, one container at a time.** For smoke clients use `http://127.0.0.1:20129` and explicitly target only the mock node. Record HTTP status/body shape and mock counters: health `200`, missing/invalid Bearer `401` without mock traffic, valid-key models list containing the fixture model, JSON completion, and SSE ending in `[DONE]`. Run the baseline’s distinct-token control (7 JSON + 7 SSE, 14 upstream completions and 14 history rows), and capture its behavior. Stop the fixture container with `docker stop --time 30 "$NAME"`; confirm inspect exit code 0, no OOM, retain logs, then `docker rm "$NAME"`. Snapshot or copy SQLite fixture files only after the stop. Start B over a disposable copy of A's data at the same mount path to exercise migration; retain the original A snapshot untouched. With B, require at least three fresh-fixture runs (one migrated, others reset): 14 mock completions with identical usage, exactly 14 new history rows per run for that account, and one last successful request immediately before the real Docker stop giving exactly 15 new compatible usage rows and 15 details. Verify persisted SQLite counts and token fields after exit; search logs for `SQLITE_BUSY` and unexpected upstreams. Also require the dashboard-session guard and PKCE S256, and strict Codex relay refresh then JSON compact with persisted synthetic credential rotation. Never log raw credentials.
4. **Prove rollback, not merely restart.** With B removed, restore A's frozen disposable snapshot at the same mount path. Start the **same pinned A digest** under the same run flags; assert the original platform, config ID, digest reference and revision, and compare A/rollback normalized config snapshots with `diff -u`. Re-run the baseline behavior/SQLite control and graceful stop against the restored data. Compare statuses, response types, mock call counts, history deltas, and config values (not timestamps/ephemeral IDs); record before/after counts, exit codes, logs and A/B image IDs/sizes. A source switchback, mutable tag, or successful health-only check cannot substitute for this rollback evidence. Remove only the named disposable container/network and fixture data when finished. Keep gate #69 blocked on any mismatch or unrun item.

## GĐ1 #70–#72 — code prepared; gate not run (2026-12-03)

Standalone benchmark preparation based on Spec v3 and Plan v3. These local changes do not wire Go into runtime ingress, authentication, outbound routing, or persistence. During this phase, no build, test suite, fixture generator, golden capture, benchmark, adapter, deployment, or push was executed. Review was static; no performance or semantic-parity claim is made.

| Issue | Local implementation | Still required before a gate decision |
|---|---|---|
| #70 | `e7f39a40`: [fixture generation and post-P1 Node oracle](../go-pipe/benchmark/fixtures/README.md), including 250,000-byte prompt cases, mock 200/3,000 output-token tiers, queue/edge cases, and hash-bound provenance. | Approved, operator-redacted AutoClaw direct trace (~3,000 chunks with reported usage), exact post-P1 regression receipt, and captured/verified Node goldens. Synthetic data is diagnostic only. The pinned post-P1 source intentionally is **not** an assertion of a coalesced Node variant. |
| #71 | `f343db75`: [isolated Go stream replay prototype](../go-pipe/benchmark/README.md), with AutoClaw peek/replay, same-format normalizers, Chat→Responses, coalescing and private UDS, plus test source. | Execute the golden, timer, cancellation, usage and race suites under separate authorization. The CLI is response replay, not full-request Go+Node A/B or production routing; source inspection does not establish parity. |
| #72 | `58c77838`: [local runner and evidence analyzer](../go-pipe/benchmark/measure/README.md) for matched slim, coalesced GĐ0a, and Go+UDS full-request jobs; separate pure and UDS replay. | Actual coalesced Node provenance, approved matched full-request adapters, representative CPU-weighted mix, approved replay and measured same-quota observations. Gate needs 100% semantic goldens, both pure/UDS **<0.15 CPU ms/output token**, eligible CPU/request improvement **≥2.5×** against coalesced GĐ0a, coverage **≥60% of baseline CPU**, and measured or conservatively evidenced full-mix path **≤40%** of GĐ0a baseline. |

**Coalesced Node baseline provenance (Plan v3 §0a.3):** obtain the actual test-server coalescing patch/base and record its source, immutable base revision, patch checksum and effective runtime configuration. Compare that server variant with the repository baseline under the same workload. The operator's historical −12% CPU figure is not new evidence and must not be counted again. No approved patch or measured variant was available in this phase.

**Disposition: NOT RUN — STOP, retain Node.** #69 image A/B and immutable rollback remain unrun. #32 remains conditional on evidence of a CPU capacity shortfall. #34 remains blocked on #72 PASS before decomposition; #35 and #36 retain their predecessor gates. No activation, promotion or rollout is supported by this preparation.

### 2026-12-03 addendum — independent server report and missing gate inputs

The [independent #69 server report](https://github.com/ngapngap/9router/issues/69#issuecomment-7365473362) reports **173/173** focused tests, **16/16** SQLite tests, and **12/12** clean requests within an 18-request mock corpus on a separate compose network. It was run on `61f2dd42fa306537775b86fdc694697bc42e01b2`, not candidate `89ff43ddf3acae0d753492217df8c3fcf93a8190`. Local Git shows the candidate's usage-attempt fix `27668c18` is **not** an ancestor of that server revision, and tracked runtime files differ. The report does not verify repeated equal-token **14/14** persistence or an immutable digest/config/behavior rollback for the candidate. Do not use it as a #69 pass or as GĐ1 performance evidence. Nothing here retested or accessed the reported server.

**Operator handoff (metadata only):** provide the exact coalesced Node source/base revision, reviewed patch SHA-256, effective coalescing settings and approved test artifact/image digest; separately provide an approved redacted AutoClaw direct replay (~3,000 chunks), post-redaction SSE/segmentation hashes, raw reported output usage, and an opaque review reference with direct-egress evidence. Use a private offline file handoff; do not commit or share raw traces, secrets, production data or server credentials. Historical traffic and latency counts are not CPU baselines.

**Full-request adapter boundary:** the standalone Go CLI accepts upstream response bytes. A reference adapter can replay those bytes over private UDS against the approved Node golden, but cannot measure the full route by wrapping this CLI around mock HTTP. It would omit or double-count retained Node auth/request shaping/routing, SQLite completion, policy/logging, or Node↔Go transport, depending on placement. A threshold-capable full-request adapter needs an approved disposable integration that actually runs those same request-side and durable accounting steps for all three comparisons, with reviewed source/runtime and observed cgroup evidence. This phase did not add production hooks or label a replay-only adapter as full-request evidence. #69 and #72 remain **NOT RUN / STOP** for these missing checks.

Static review also found a real oracle/spec discrepancy: the pinned Node passthrough can forward repeated upstream `[DONE]` markers, while the Go prototype emits one. The synthetic `autoclaw-duplicate-done-edge` retains the raw Node witness and marks it as a divergence, not ordinary semantic parity. It blocks a 100% parity claim until the behavior is resolved; do not omit it or normalize captured bytes to manufacture success.

The gate analyzer now checks the actual hash-bound Node capture and named Vitest results, plus the dedicated Go JSON package/case results and source binding; declared pass counts no longer suffice. It checks each route at both long-prompt token tiers, authentic replay provenance, before/after cgroup hierarchy and worker placement, observed profile, and path-specific evidence for request handling and durable accounting. These checks validate the supplied evidence; they do not authenticate the operator or prove coverage without a reviewed run. No suite, fixture generation, oracle capture, build, adapter, or benchmark was executed for this static audit.

### 2026-12-03 follow-up — narrow Node DONE fix; new oracle pending verification

The same-format Chat passthrough now retains its first upstream `[DONE]`, drops repeats (including a duplicate in the EOF buffer) and their immediate separator, and continues processing trailing usage/frames. The source fix and focused test source are pinned at `15e4e8d74f571d433b42c2b8ce4c128e43235f31`. Translated paths and synthetic EOF behavior were not changed. The historical `f8e2f10622151c30a19ab53e4111f8b6b3daab6b` oracle and its duplicate-DONE evidence above remain historical, not valid for a new gate.

For new evidence, use a clean exact-pin checkout, a fresh approved hash-bound Node regression receipt (including the five named passthrough assertions), a freshly captured Node golden, and an uncached Go parity result bound to that capture and the new integration. Keep `autoclaw-duplicate-done-edge` outside timing but required for exact parity: two upstream sentinels, exactly one retained raw Node sentinel and one Go sentinel, full semantic frame/usage/truncation comparison. The prior `comparison` marker is rejected; no waiver or omission is accepted. See the [fixture](../go-pipe/benchmark/fixtures/README.md), [Go parity](../go-pipe/benchmark/README.md), and [measurement](../go-pipe/benchmark/measure/README.md) instructions.

**NOT RUN / STOP, retain Node.** Only static review and diff checks were performed. No tests, build, oracle capture, benchmark, deployment, or push; #69 remains scoped to its original candidate and unresolved image checks. The authentic redacted trace, coalesced Node provenance, and approved equal-quota full-request adapters/measurements are still needed for #72. GĐ2 remains blocked.
