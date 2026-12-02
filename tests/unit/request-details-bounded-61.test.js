import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildOnStreamComplete, handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { getRequestDetailById, saveRequestDetail } from "../../src/lib/db/repos/requestDetailsRepo.js";
import { TABLES, buildCreateTableSql } from "../../src/lib/db/schema.js";

const fixture = vi.hoisted(() => ({ adapter: null }));
vi.mock("../../src/lib/db/driver.js", () => ({ getAdapter: async () => fixture.adapter }));
vi.mock("../../src/lib/db/repos/settingsRepo.js", () => ({ getSettings: async () => ({
  enableObservability: true, observabilityBatchSize: 1, observabilityMaxJsonSize: 1,
}) }));
vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: (...args) => saveRequestDetail(...args),
  saveRequestUsage: vi.fn(async () => {}), appendRequestLog: vi.fn(async () => {}), trackPendingRequest: vi.fn(),
}));

let db;
beforeAll(() => {
  vi.stubEnv("ENABLE_REQUEST_LOGS", "true");
  db = new DatabaseSync(":memory:");
  fixture.adapter = {
    get: (sql, params = []) => db.prepare(sql).get(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params),
    transaction: (fn) => fn(),
  };
  db.exec(buildCreateTableSql("requestDetails", TABLES.requestDetails));
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { db.close(); fixture.adapter = null; vi.unstubAllEnvs(); });

const waitForDetail = (id, state) => vi.waitFor(async () => {
  const detail = await getRequestDetailById(id);
  expect(detail).not.toBeNull();
  if (state) expect(detail.response.state).toBe(state);
  return detail;
});

it("writes redacted start and completion summaries for the same streaming record", async () => {
  const privateText = "PRIVATE_PROMPT_".repeat(20000);
  const body = { model: "test", messages: [{ role: "user", content: privateText }], tools: [{}] };
  const translatedBody = { input: [{ content: privateText }], credentials: "PRIVATE_KEY" };
  const request = {
    provider: "autoclaw", model: "test", connectionId: "mock-connection", body, translatedBody,
    stream: true, requestStartTime: Date.now(),
  };
  const { onStreamComplete, streamDetailId, trackTruncation } = buildOnStreamComplete(request);
  let upstream;
  const upstreamBody = new ReadableStream({ start(controller) { upstream = controller; } });
  const response = await handleStreamingResponse({
    ...request, onStreamComplete, streamDetailId, onTruncated: trackTruncation,
    sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI,
    providerResponse: new Response(upstreamBody, { headers: { "content-type": "text/event-stream" } }),
    streamController: createStreamController(),
  });
  const start = await waitForDetail(streamDetailId, "in_progress");
  expect(start).toMatchObject({
    status: "success", request: { redacted: true, stream: true, messageCount: 1, toolCount: 1 },
    providerRequest: { redacted: true, inputItemCount: 1 },
  });
  const sse = (frame) => `data: ${JSON.stringify(frame)}\n\n`;
  upstream.enqueue(new TextEncoder().encode(sse({
    id: "chatcmpl-detail", choices: [{ delta: { content: "PRIVATE_ANSWER" } }],
    usage: { prompt_tokens: 8, completion_tokens: 2 },
  }) + "data: [DONE]\n\n"));
  upstream.close();
  expect(await response.response.text()).toContain("PRIVATE_ANSWER");
  const finish = await waitForDetail(streamDetailId, "complete");
  expect(finish).toMatchObject({ status: "success", response: { redacted: true, hasContent: true }, tokens: { prompt_tokens: 8, completion_tokens: 2 } });
  expect(db.prepare("SELECT COUNT(*) AS count FROM requestDetails WHERE id = ?").get(streamDetailId).count).toBe(1);
  for (const detail of [start, finish]) expect(JSON.stringify(detail)).not.toContain("PRIVATE_");
});

it("does not stringify a huge field and strips credential headers without mutating the caller", async () => {
  const toJSON = vi.fn(() => ({ data: "must not be invoked" }));
  const getter = vi.fn(() => "SECRET");
  const big = { toJSON, prompt: "private oversized prompt".repeat(20000) };
  const headers = { Authorization: "secret", "X-9r-Peer-Token": "secret", "X-Foo": "safe" };
  const request = { headers, get dangerous() { return getter(); } };
  const stringify = vi.spyOn(JSON, "stringify");
  await saveRequestDetail({ id: "bounds", status: "error", request, providerRequest: big });
  const row = await waitForDetail("bounds");
  expect(row.status).toBe("error");
  expect(row.request).toEqual({ headers: { "X-Foo": "safe" } });
  expect(row.providerRequest).toEqual({ _truncated: true });
  expect(headers.Authorization).toBe("secret");
  expect(toJSON).not.toHaveBeenCalled();
  expect(getter).not.toHaveBeenCalled();
  expect(stringify.mock.calls.some(([value]) => value === request || value === big)).toBe(false);
});
