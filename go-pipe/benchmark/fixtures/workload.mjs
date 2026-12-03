import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

export const promptBytes = 250_000;
export const syntheticClockMs = 1_796_200_000_000;
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const json = (data) => Buffer.from(`${JSON.stringify(data, null, 2)}\n`);
export const duplicateDoneCaseId = "autoclaw-duplicate-done-edge";
export function doneLines(bytes) {
  return bytes.toString("utf8").match(/^data:[ \t]*\[DONE\][ \t]*\r?\n/gm) ?? [];
}
export const manifestVersion = 1;
const maxArtifactBytes = 16 * 1024 * 1024;
const digest = /^[a-f0-9]{64}$/;
const caseId = /^[a-z][a-z0-9-]{0,79}$/;

export function readLocalFile(dir, file) {
  if (typeof file !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(file) || basename(file) !== file) {
    throw new Error("expected a plain local artifact filename");
  }
  const location = join(dir, file);
  const info = lstatSync(location);
  if (!info.isFile() || info.size > maxArtifactBytes) throw new Error(`invalid artifact: ${file}`);
  return readFileSync(location);
}

export function checkPrivatePath(path, repoRoot) {
  if (!isAbsolute(path) || /^(?:\\\\|\/\/)/.test(path)) throw new Error("use an absolute local path");
  const actual = realpathSync(path);
  const root = realpathSync(repoRoot);
  const key = (v) => process.platform === "win32" ? v.toLowerCase().replaceAll("\\", "/") : v;
  if (/^(?:\\\\|\/\/)/.test(actual) || key(actual) === key(root) || key(actual).startsWith(`${key(root)}/`)) {
    throw new Error("use a disposable local directory outside the source checkout");
  }
  return actual;
}

export function readChecked(dir, artifact) {
  if (!artifact || !digest.test(artifact.sha256 ?? "")) throw new Error("missing SHA-256 descriptor");
  const bytes = readLocalFile(dir, artifact.file);
  if (bytes.length !== artifact.bytes || sha256(bytes) !== artifact.sha256) {
    throw new Error(`artifact mismatch: ${artifact.file}`);
  }
  return bytes;
}

export function requestBody(route, id, size, tools = []) {
  const prompt = `Synthetic #70 ${id}. `.padEnd(size, "abcd0123 ");
  return route === "autoclaw-direct"
    ? { model: "zai_glm-5.3-flash", messages: [{ role: "user", content: prompt }], stream: true, stream_options: { include_usage: true } }
    : { model: "fixture-chat", input: [{ role: "user", content: prompt }], stream: true, ...(tools.length ? { tools } : {}) };
}

export function inspectSSE(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const frames = text.replaceAll("\r\n", "\n").split("\n\n").filter((frame) => frame.trim());
  let outputTokens = null;
  let contentFrames = 0;
  let doneCount = 0;
  let dataAfterDone = false;
  let malformedData = false;
  let queue = false;
  for (const frame of frames) {
    const lines = frame.split("\n");
    const payloads = lines.filter((line) => /^data:/.test(line)).map((line) => line.slice(5).replace(/^ /, ""));
    if (!payloads.length) continue;
    const data = payloads.join("\n");
    if (data === "[DONE]") { doneCount++; continue; }
    if (doneCount) dataAfterDone = true;
    let value;
    try { value = JSON.parse(data); } catch { malformedData = true; continue; } // Intentional synthetic malformed-data edge.
    if (lines.some((line) => /^event:\s*zwork_queue\s*$/.test(line)) && value?.status === "queueing") queue = true;
    if (value?.choices?.some?.((choice) => typeof choice.delta?.content === "string" && choice.delta.content.length)) contentFrames++;
    const count = value?.usage?.completion_tokens;
    // Zero placeholder snapshots are not evidence of reported output for a completed turn.
    if (Number.isSafeInteger(count) && count > 0) outputTokens = count;
  }
  return { outputTokens, contentFrames, doneCount, dataAfterDone, malformedData, queue };
}

function synthetic(route, id, frameParts, { purpose = "measure", usageSource = "reported", tools = [], toolNameMap } = {}) {
  const frames = frameParts.map((part) => Buffer.from(part));
  const upstream = Buffer.concat(frames);
  const inspection = inspectSSE(upstream);
  const size = purpose === "measure" ? promptBytes : 128;
  return {
    meta: { id, route, origin: "synthetic", purpose, usageSource, outputTokens: inspection.outputTokens, promptBytes: size,
      contentFrames: inspection.contentFrames, upstreamChunks: frames.length, expectedStatus: purpose === "queue" ? 429 : 200,
      ...(toolNameMap ? { toolNameMap } : {}) },
    request: json(requestBody(route, id, size, tools)), upstream, chunks: json(frames.map((part) => part.length)),
  };
}

const event = (value) => `data: ${JSON.stringify(value)}\n\n`;
const done = "data: [DONE]\n\n";
const model = "fixture-chat";
const chunk = (id, delta, finish_reason = null, extra = {}) => event({
  id, object: "chat.completion.chunk", created: syntheticClockMs / 1000, model,
  choices: [{ index: 0, delta, finish_reason }], ...extra,
});
const reported = (output) => ({
  prompt_tokens: 62_500, completion_tokens: output, total_tokens: 62_500 + output,
  prompt_tokens_details: { cached_tokens: 64 }, completion_tokens_details: { reasoning_tokens: 0 },
});
const trailer = (id, output) => event({ id, object: "chat.completion.chunk", created: syntheticClockMs / 1000, model, choices: [], usage: reported(output) });

export function syntheticCases() {
  const cases = [];
  for (const [route, label] of [["autoclaw-direct", "autoclaw-direct"], ["chat-responses", "chat-to-responses"]]) {
    for (const output of [200, 3000]) {
      const id = `${label}-${output}`;
      const streamId = `chatcmpl-${id}`;
      const words = [" alpha", " beta", " gamma", " delta", " echo", " café", " ridge", " ocean"];
      const parts = [": fixture heartbeat\n\n", chunk(streamId, { role: "assistant" })];
      for (let n = 0; n < output; n++) parts.push(chunk(streamId, { content: words[n % words.length] }));
      // AutoClaw direct must exercise the reported-usage finish wire-buffer path.
      // Responses must exercise pending completion with a real usage-only trailer.
      if (route === "autoclaw-direct") parts.push(chunk(streamId, {}, "stop", { usage: reported(output) }));
      else parts.push(chunk(streamId, {}, "stop"), trailer(streamId, output));
      parts.push(done);
      cases.push(synthetic(route, id, parts));
    }
  }
  cases.push(synthetic("autoclaw-direct", "autoclaw-queue", [
    ": queue heartbeat\n\n", "event:zwork_queue\n", 'data:{"status":"queueing","subtitle":"Fixture queue notice"}\n\n',
  ], { purpose: "queue", usageSource: "none" }));

  const tool = { index: 0, id: "call_fixture_weather", type: "function", function: { name: "weather_proxy", arguments: '{"city":' } };
  const custom = { index: 1, id: "call_fixture_note", type: "function", function: { name: "write_note", arguments: '{"input":"hello"}' } };
  const tools = [{ type: "custom", name: "write_note", description: "Synthetic note" }];
  const edge = "chatcmpl-fixture-tool-edge";
  const unicode = Buffer.from(chunk(edge, { content: "<think>café" }));
  const split = unicode.indexOf(Buffer.from("é")) + 1;
  cases.push(synthetic("chat-responses", "chat-to-responses-tool-think-edge", [
    chunk(edge, { role: "assistant" }, null, { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }),
    unicode.subarray(0, split), unicode.subarray(split), chunk(edge, { content: "</think>answer" }),
    chunk(edge, { tool_calls: [tool, custom] }), chunk(edge, { tool_calls: [{ index: 0, function: { arguments: '"X"}' } }] }),
    chunk(edge, {}, "tool_calls"), trailer(edge, 5), done,
  ], { purpose: "edge", tools, toolNameMap: { weather_proxy: "weather" } }));
  cases.push(synthetic("chat-responses", "chat-to-responses-truncated-edge", [
    chunk("chatcmpl-fixture-truncated", { role: "assistant", content: "partial answer" }),
  ], { purpose: "edge", usageSource: "estimated" }));
  cases.push(synthetic("autoclaw-direct", "autoclaw-estimated-edge", [
    "data: {malformed}\n\n",
    event({ id: "chat", extend_fields: { requestId: "fixture-id-seed" }, model, prompt_filter_results: [],
      choices: [{ index: 0, delta: { role: "assistant", content: "no reported usage" }, content_filter_results: {} }] }),
    chunk("chatcmpl-fixture-id-seed", { tool_calls: [] }, "stop"), done,
  ], { purpose: "edge", usageSource: "estimated" }));
  const duplicate = "chatcmpl-fixture-duplicate-done";
  cases.push(synthetic("autoclaw-direct", duplicateDoneCaseId, [
    chunk(duplicate, { role: "assistant", content: "synthetic answer" }),
    chunk(duplicate, {}, "stop", { usage: reported(5) }), done, done,
  ], { purpose: "edge" }));
  const alias = "chatcmpl-fixture-direct-alias";
  cases.push(synthetic("autoclaw-direct", "autoclaw-tool-alias-edge", [
    chunk(alias, { role: "assistant" }),
    chunk(alias, { tool_calls: [tool] }),
    chunk(alias, { tool_calls: [{ index: 0, function: { arguments: '"X"}' } }] }),
    chunk(alias, {}, "tool_calls", { usage: reported(5) }), done,
  ], { purpose: "edge", toolNameMap: { weather_proxy: "weather" } }));
  return cases;
}

export function loadManifest(dir) {
  const bytes = readLocalFile(dir, "manifest.json");
  const manifest = JSON.parse(bytes);
  if (manifest.schemaVersion !== manifestVersion || !Array.isArray(manifest.cases) || !manifest.cases.length) throw new Error("invalid fixture manifest");
  const seen = new Set();
  for (const item of manifest.cases) {
    if (!item || !caseId.test(item.id ?? "") || seen.has(item.id) || !["autoclaw-direct", "chat-responses"].includes(item.route)
      || !["synthetic", "authorized-redacted"].includes(item.origin) || !["measure", "queue", "edge"].includes(item.purpose)
      || !["reported", "estimated", "none"].includes(item.usageSource) || ![200, 429].includes(item.expectedStatus)
      || !Number.isSafeInteger(item.promptBytes) || item.promptBytes < 1
      || !Number.isSafeInteger(item.contentFrames) || item.contentFrames < 0
      || !Number.isSafeInteger(item.upstreamChunks) || item.upstreamChunks < 1) throw new Error("invalid fixture case");
    const fixedDoneWitness = item.id === duplicateDoneCaseId;
    if (Object.hasOwn(item, "comparison") || (fixedDoneWitness && (item.origin !== "synthetic"
      || item.purpose !== "edge" || item.route !== "autoclaw-direct" || item.expectedStatus !== 200
      || item.usageSource !== "reported"))) {
      throw new Error("historical fixture comparison modes are not valid for the current oracle");
    }
    if (item.origin === "authorized-redacted" && (item.route !== "autoclaw-direct" || item.purpose !== "measure"
      || item.usageSource !== "reported" || item.provenance?.effectiveEgress !== "direct"
      || !digest.test(item.provenance?.approvalSha256 ?? "") || !digest.test(item.provenance?.egressEvidenceSha256 ?? ""))) {
      throw new Error("invalid authorized-redacted fixture provenance");
    }
    seen.add(item.id);
  }
  if (!seen.has(duplicateDoneCaseId)) throw new Error(`missing required fixture: ${duplicateDoneCaseId}`);
  return { manifest, checksum: sha256(bytes) };
}

export function loadCase(dir, meta) {
  const request = JSON.parse(readChecked(dir, meta.request));
  const upstream = readChecked(dir, meta.upstream);
  const sizes = JSON.parse(readChecked(dir, meta.chunks));
  const inspection = inspectSSE(upstream);
  if (meta.id === duplicateDoneCaseId && (inspection.doneCount !== 2 || inspection.dataAfterDone
    || inspection.malformedData || !upstream.toString("utf8").endsWith("data: [DONE]\n\ndata: [DONE]\n\n")
    || doneLines(upstream).length !== 2)) {
    throw new Error("duplicate-DONE fixture must contain two canonical upstream sentinels with no following payload");
  }
  if (meta.origin === "authorized-redacted" && (inspection.doneCount !== 1 || inspection.dataAfterDone || inspection.malformedData
    || meta.upstreamChunks < 2700 || meta.upstreamChunks > 3300 || inspection.contentFrames < 1)) {
    throw new Error(`invalid authorized-redacted replay boundary: ${meta.id}`);
  }
  const prompt = meta.route === "autoclaw-direct" ? request?.messages?.[0]?.content : request?.input?.[0]?.content;
  if (request.stream !== true || typeof prompt !== "string" || Buffer.byteLength(prompt) !== meta.promptBytes
    || inspection.outputTokens !== meta.outputTokens || inspection.contentFrames !== meta.contentFrames
    || inspection.queue !== (meta.expectedStatus === 429)
    || (meta.usageSource === "reported") !== (meta.outputTokens !== null)
    || !Array.isArray(sizes) || sizes.length !== meta.upstreamChunks || sizes.some((n) => !Number.isSafeInteger(n) || n < 1)
    || sizes.reduce((a, n) => a + n, 0) !== upstream.length) throw new Error(`invalid replay shape: ${meta.id}`);
  let position = 0;
  return { request, frames: sizes.map((size) => upstream.subarray(position, position += size)) };
}
