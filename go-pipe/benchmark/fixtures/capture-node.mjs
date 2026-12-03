import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { captureClockMs, verifyRegressions } from "./regression-receipt.mjs";
import { checkPrivatePath, json, loadCase, loadManifest, sha256 } from "./workload.mjs";
import { assertReplayConsumed, setResponseForReplay } from "./capture-transport.mjs";

const sourceRef = "f8e2f10622151c30a19ab53e4111f8b6b3daab6b";
const toolsRoot = fileURLToPath(new URL("../../../", import.meta.url));
const [sourceDir, fixtureDir, evidenceDir, destination, ...extra] = process.argv.slice(2);
if (!destination || extra.length) throw new Error("usage: node capture-node.mjs <post-P1-source-dir> <fixtures-dir> <regression-evidence-dir> <fresh-output-dir> (all absolute local paths)");
const sourceRoot = checkPrivatePath(sourceDir, toolsRoot);
const fixtures = checkPrivatePath(checkPrivatePath(fixtureDir, toolsRoot), sourceRoot);
const evidence = checkPrivatePath(checkPrivatePath(evidenceDir, toolsRoot), sourceRoot);
const outParent = checkPrivatePath(checkPrivatePath(dirname(destination), toolsRoot), sourceRoot);
const output = join(outParent, basename(destination));
if (output === outParent || dirname(output) !== outParent) throw new Error("use a fresh directory basename");

function git(...args) {
  return execFileSync("git", ["-C", sourceRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
if (git("rev-parse", "HEAD") !== sourceRef || git("status", "--porcelain=v1", "--untracked-files=normal")) {
  throw new Error(`use a separate clean checkout of approved post-P1 Node ref ${sourceRef}`);
}
const regressions = verifyRegressions(evidence, sourceRef);
const { manifest, checksum } = loadManifest(fixtures);
const inputs = manifest.cases.map((item) => ({ item, ...loadCase(fixtures, item) }));

const dataDir = mkdtempSync(join(outParent, ".node-oracle-data-"));
process.env.DATA_DIR = dataDir;
process.env.MODEL_CATALOG_SYNC = "off";
process.env.DISABLE_BACKGROUND_TOKEN_REFRESH = "1";
process.env.DISABLE_POINTS_RECHECK = "1";
process.env.NODE_ENV = "production";
// Defense-in-depth in addition to offline execution; the source proxy import itself
// is redirected to the in-memory transport seam, not to a different live route.
globalThis.fetch = async () => { throw new Error("capture only permits local fixture streams"); };
register(new URL("./capture-loader.mjs", import.meta.url), import.meta.url, {
  data: { sourceRoot, transportURL: new URL("./capture-transport.mjs", import.meta.url).href,
    sinkURL: new URL("./capture-sink.mjs", import.meta.url).href },
});
const source = (file) => import(pathToFileURL(join(sourceRoot, file)).href);
const { AutoClawExecutor } = await source("open-sse/executors/autoclaw.js");
const { FORMATS } = await source("open-sse/translator/formats.js");
const { translateRequest } = await source("open-sse/translator/index.js");
const { handleStreamingResponse } = await source("open-sse/handlers/chatCore/streamingHandler.js");
const { createStreamController } = await source("open-sse/utils/streamHandler.js");

function upstreamSSE(frames) {
  let i = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (i === frames.length) controller.close();
      else controller.enqueue(frames[i++]);
    },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

async function run({ item, request, frames }) {
  const direct = item.route === "autoclaw-direct";
  // Stream accounting uses the client request shape, not AutoClaw's rewritten
  // upstream request or the translated Chat body of a Responses client.
  const body = structuredClone(request);
  const requestForPreparation = structuredClone(request);
  const provider = direct ? "autoclaw" : "openai-compatible-fixture";
  const model = body.model;
  const sourceFormat = direct ? FORMATS.OPENAI : FORMATS.OPENAI_RESPONSES;
  const targetFormat = FORMATS.OPENAI;
  const credentials = direct ? { accessToken: "fixture.mock.signature", providerSpecificData: {} } : null;
  const startedAt = Date.now();
  const streamController = createStreamController({ provider, model });
  const translatedBody = translateRequest(sourceFormat, targetFormat, model, requestForPreparation, true, credentials, provider);
  const customToolNames = translatedBody._customToolNames ?? null;
  delete translatedBody._customToolNames;
  let providerResponse = upstreamSSE(frames);
  let finalBody = translatedBody;
  if (direct) {
    setResponseForReplay(providerResponse);
    const result = await new AutoClawExecutor().execute({ model, body: translatedBody, stream: true, credentials });
    assertReplayConsumed();
    ({ response: providerResponse, transformedBody: finalBody } = result);
  }
  const completions = [];
  const truncations = [];
  let response = providerResponse;
  if (providerResponse.ok) {
    ({ response } = await handleStreamingResponse({ providerResponse, provider, model, sourceFormat, targetFormat,
      body, stream: true, translatedBody, finalBody, requestStartTime: startedAt, streamController,
      toolNameMap: item.toolNameMap ? new Map(Object.entries(item.toolNameMap)) : null,
      customToolNames, credentials,
      onStreamComplete: (_preview, rawUsage) => completions.push(rawUsage ?? null),
      onTruncated: ({ truncated }) => truncations.push(truncated),
    }));
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (response.status !== item.expectedStatus || !bytes.length || (providerResponse.ok && completions.length !== 1)) {
    throw new Error(`unexpected oracle result for ${item.id}`);
  }
  if (item.usageSource === "reported" && completions[0]?.completion_tokens !== item.outputTokens) {
    throw new Error(`unexpected raw output usage for ${item.id}`);
  }
  if (item.usageSource === "estimated" && completions[0]?.estimated !== true) {
    throw new Error(`expected a labelled raw estimate for ${item.id}`);
  }
  if (item.id === "autoclaw-estimated-edge") {
    const content = bytes.toString("utf8").split("\n")
      .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)))
      .find((value) => value.choices?.[0]?.delta?.content === "no reported usage");
    if (content?.id !== "chatcmpl-fixture-id-seed") throw new Error("expected repair from extend_fields.requestId");
  }
  // Preserve the Node wire exactly even when retained Node and the one-DONE
  // specification disagree. This witness is not ordinary semantic parity.
  if (item.comparison === "spec-single-done" && bytes.toString("utf8").split("\n")
    .filter((line) => /^data:\s*\[DONE\]\s*$/.test(line)).length !== 2) {
    throw new Error(`duplicate DONE witness no longer reproduces at ${sourceRef}`);
  }
  return { bytes, rawUsage: completions[0] ?? null, truncations, status: response.status,
    contentType: response.headers.get("content-type"), ...(item.comparison ? { comparison: item.comparison } : {}) };
}

// Pin Node's volatile event timestamps, not timers. This oracle is non-timed and
// has no deadline/error schedules; the focused regressions exercise the real timers.
const clock = Date.now;
Date.now = () => captureClockMs;
const captured = [];
try {
  for (const item of inputs) captured.push({ caseId: item.item.id, ...await run(item) });
} finally {
  Date.now = clock;
}
mkdirSync(output, { mode: 0o700 });
function write(file, bytes) {
  writeFileSync(join(output, file), bytes, { flag: "wx", mode: 0o600 });
  return { file, sha256: sha256(bytes), bytes: bytes.length };
}
const report = {
  schemaVersion: 1, sourceRef, nodeVersion: process.version, fixtureManifestSha256: checksum, captureClockMs,
  scope: "in-memory post-P1 Node stream oracle; not quota, DB, policy, HTTP, or timed benchmark evidence",
  regressions,
  cases: captured.map(({ caseId, bytes, ...result }) => ({ caseId, ...result,
    wire: write(`${caseId}.node.${result.status === 200 ? "sse" : "json"}`, bytes),
  })),
};
const index = write("goldens.json", json(report));
process.stdout.write(`${index.sha256}  ${index.file}\n`);
