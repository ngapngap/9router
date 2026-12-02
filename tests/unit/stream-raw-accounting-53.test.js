import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";
import { buildOnStreamComplete } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { TABLES, buildCreateTableSql } from "../../src/lib/db/schema.js";
import { saveRequestUsage } from "../../src/lib/db/repos/usageRepo.js";

const fixture = vi.hoisted(() => ({ adapter: null }));
vi.mock("../../src/lib/db/driver.js", () => ({ getAdapter: async () => fixture.adapter }));
vi.mock("../../src/lib/db/repos/pricingRepo.js", () => ({
  getPricingForModel: async () => ({ input: 2, output: 8, cached: 0.5 }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  saveRequestUsage: (...args) => saveRequestUsage(...args),
  saveRequestDetail: vi.fn(async () => {}),
  appendRequestLog: vi.fn(async () => {}),
  trackPendingRequest: vi.fn(),
}));

const encoder = new TextEncoder();
const body = { messages: [{ role: "user", content: "four" }] };
const estimatedInput = Math.ceil(JSON.stringify(body).length / 4);
const reportedUsage = {
  prompt_tokens: 40,
  completion_tokens: 11,
  total_tokens: 51,
  prompt_tokens_details: { cached_tokens: 10 },
};
const sse = (frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`;
const frame = (delta, finish_reason = null, usage) => ({
  id: "chatcmpl-billing", object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason }],
  ...(usage && { usage }),
});
let db;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  fixture.adapter = {
    get: (sql, params = []) => db.prepare(sql).get(...params),
    all: (sql, params = []) => db.prepare(sql).all(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params),
    transaction: (fn) => {
      db.exec("BEGIN");
      try { const result = fn(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
  for (const [name, definition] of Object.entries(TABLES)) {
    db.exec(buildCreateTableSql(name, definition));
    for (const index of definition.indexes || []) db.exec(index);
  }
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network is not allowed"); }));
});

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  for (const timer of Object.values(global._statsEmitTimers || {})) clearTimeout(timer);
  fixture.adapter = null;
  db.close();
});

async function runBilling(frames) {
  const log = { line: vi.fn() };
  const { onStreamComplete } = buildOnStreamComplete({
    provider: "autoclaw", model: "billing", attemptId: "billing-attempt", connectionId: "mock-connection",
    requestStartTime: Date.now(), body, stream: true, clientRawRequest: { endpoint: "/v1/chat/completions" }, log,
  });
  const complete = vi.fn(onStreamComplete);
  const transform = createPassthroughStreamWithLogger("autoclaw", null, "billing", "mock-connection", body, complete);
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(frames.map(sse).join("")));
      controller.close();
    },
  }).pipeThrough(transform));
  const text = await response.text();
  const wire = text.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(5)));
  const finish = wire.find((item) => item.choices?.[0]?.finish_reason);
  expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
  expect(complete).toHaveBeenCalledTimes(1);
  const row = await vi.waitFor(() => {
    const rows = db.prepare("SELECT * FROM usageHistory").all();
    expect(rows).toHaveLength(1);
    return rows[0];
  });
  return { finish, usage: complete.mock.calls[0][1], row, log };
}

describe("OpenAI streaming usage: DB and wire are separate", () => {
  it("reports provider counts, bills raw cache-inclusive counts, and buffers only the finish frame", async () => {
    const { finish, usage, row } = await runBilling([frame({ content: "abcdefgh" }), frame({}, "stop", reportedUsage), "[DONE]"]);
    expect(finish.usage).toEqual({ ...reportedUsage, prompt_tokens: 2040, total_tokens: 2051, cached_tokens: 10 });
    expect(usage).toMatchObject({ prompt_tokens: 40, completion_tokens: 11, cached_tokens: 10 });
    expect(row).toMatchObject({ attemptId: "billing-attempt", promptTokens: 40, completionTokens: 11 });
    expect(JSON.stringify(finish)).not.toContain("billing-attempt");
    expect(JSON.parse(row.tokens)).toMatchObject({ prompt_tokens: 40, completion_tokens: 11, cached_tokens: 10 });
    expect(JSON.parse(row.tokens).estimated).toBeUndefined();
    expect(row.cost).toBeCloseTo((30 * 2 + 10 * 0.5 + 11 * 8) / 1e6, 12);
  });

  it("stores and bills a labelled raw estimate while the wire carries its own buffered copy", async () => {
    const { finish, usage, row } = await runBilling([frame({ content: "abcdefgh" }), frame({}, "stop"), "[DONE]"]);
    expect(finish.usage).toEqual({ prompt_tokens: estimatedInput + 2000, completion_tokens: 2, total_tokens: estimatedInput + 2002, estimated: true });
    expect(usage).toEqual({ prompt_tokens: estimatedInput, completion_tokens: 2, total_tokens: estimatedInput + 2, estimated: true });
    expect(row).toMatchObject({ promptTokens: estimatedInput, completionTokens: 2 });
    expect(JSON.parse(row.tokens)).toMatchObject(usage);
    expect(row.cost).toBeCloseTo((estimatedInput * 2 + 2 * 8) / 1e6, 12);
  });

  it("uses a late reported trailer rather than folding it into an earlier wire estimate", async () => {
    const trailer = { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } };
    const { finish, usage, row } = await runBilling([frame({ content: "abcdefgh" }), frame({}, "stop"), trailer, "[DONE]"]);
    expect(finish.usage.estimated).toBe(true);
    expect(usage).toEqual({ prompt_tokens: 3, completion_tokens: 1 });
    expect(JSON.parse(row.tokens).estimated).toBeUndefined();
    expect(row).toMatchObject({ promptTokens: 3, completionTokens: 1 });
    expect(row.cost).toBeCloseTo((3 * 2 + 8) / 1e6, 12);
  });
});
