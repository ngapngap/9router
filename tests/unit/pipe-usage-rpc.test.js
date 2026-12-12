import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/auth/trustedPeer.js", () => ({ isTrustedPipeCallback: vi.fn() }));
vi.mock("../../src/lib/db/driver.js", () => ({ getAdapter: vi.fn() }));
vi.mock("../../src/lib/db/repos/requestDetailsRepo.js", () => ({
  getObservabilityConfig: vi.fn(async () => ({ enabled: true, maxRecords: 200 })),
}));
vi.mock("../../src/lib/db/repos/pricingRepo.js", () => ({
  getPricingForModel: vi.fn(async () => ({ input: 2, output: 8, cached: 1, cache_creation: 3, reasoning: 4 })),
}));

import { POST } from "../../src/app/internal/usage/route.js";
import { isTrustedPipeCallback } from "../../src/lib/auth/trustedPeer.js";
import { getAdapter } from "../../src/lib/db/driver.js";
import { statsEmitter } from "../../src/lib/db/repos/usageRepo.js";
import { TABLES, buildCreateTableSql } from "../../src/lib/db/schema.js";

let db;
const event = (suffix, overrides = {}) => ({
  v: 1, kind: "pipeUsage", eventId: `r${suffix}/a${suffix}/final`, requestId: `r${suffix}`, attemptId: `a${suffix}`,
  outcome: "completed", usageSource: "reported", committed: true, truncated: false,
  tokens: { input: 40, output: 20, cachedInput: 5, cacheCreation: 2, reasoningOutput: 3 },
  usageMeta: { provider: "autoclaw", model: "model", connectionId: "connection", apiKeyId: "key-id", endpoint: "/v1/responses", startedAtMs: Date.now() },
  ...overrides,
});
const request = (text) => new Request("http://ipc/internal/usage", {
  method: "POST", headers: { "content-type": "application/x-ndjson" }, body: text,
});
const post = (...events) => POST(request(events.map((item) => JSON.stringify(item) + "\n").join("")));
const count = (table) => db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(isTrustedPipeCallback).mockReturnValue(true);
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA synchronous=NORMAL");
  for (const name of ["_meta", "usageHistory", "usageDaily", "processedUsageEvents", "requestDetails"]) {
    db.exec(buildCreateTableSql(name, TABLES[name]));
    for (const index of TABLES[name].indexes || []) db.exec(index);
  }
  vi.mocked(getAdapter).mockResolvedValue({
    get: (sql, params = []) => db.prepare(sql).get(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params),
    exec: (sql) => db.exec(sql),
    transaction: (fn) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = fn();
        db.exec("COMMIT");
        return value;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  });
});

afterEach(async () => {
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  statsEmitter.removeAllListeners("update");
  db.close();
});

describe("private usage IPC", () => {
  it("commits unbuffered cache-inclusive token facts and emits only after commit", async () => {
    const update = vi.fn(() => expect(count("usageHistory")).toBe(1));
    statsEmitter.on("update", update);
    const e = event(1);
    const result = await post(e);
    expect(result.status).toBe(200);
    expect(db.prepare("PRAGMA synchronous").get().synchronous).toBe(1);
    expect(await result.text()).toBe(JSON.stringify({ v: 1, kind: "usageAck", eventId: e.eventId }) + "\n");
    const row = db.prepare("SELECT * FROM usageHistory").get();
    expect(row).toMatchObject({ promptTokens: 40, completionTokens: 20, status: "ok", apiKey: "id:key-id" });
    expect(row.cost).toBeCloseTo((33 * 2 + 5 + 2 * 3 + 20 * 8 + 3 * 4) / 1e6);
    expect(JSON.parse(row.meta)).toEqual({ usageSource: "reported", truncated: false });
    expect(JSON.parse(db.prepare("SELECT data FROM usageDaily").get().data)).toMatchObject({ requests: 1, promptTokens: 40, completionTokens: 20 });
    await vi.runAllTimersAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect((await post(e)).status).toBe(200); // simulate lost first ACK
    await vi.runAllTimersAsync();
    expect(update).toHaveBeenCalledTimes(1);
    expect(count("usageHistory")).toBe(1);
    expect(db.prepare("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'").get().value).toBe("1");
  });

  it("persists post-commit cancelled estimates and distinguishes missing facts from zeros", async () => {
    const estimated = event(2, {
      outcome: "cancelled", usageSource: "estimated",
      tokens: { input: 10, output: 1, cachedInput: null, cacheCreation: null, reasoningOutput: null },
    });
    const missing = event(3, {
      outcome: "cancelled", usageSource: "missing",
      tokens: { input: null, output: null, cachedInput: null, cacheCreation: null, reasoningOutput: null },
    });
    expect((await post(estimated, missing)).status).toBe(200);
    const rows = db.prepare("SELECT * FROM usageHistory ORDER BY id").all();
    expect(rows[0]).toMatchObject({ status: "cancelled", promptTokens: 10, completionTokens: 1 });
    expect(rows[0].cost).toBeCloseTo(28 / 1e6);
    expect(rows[1]).toMatchObject({ status: "cancelled", promptTokens: null, completionTokens: null, cost: 0 });
    const detail = JSON.parse(db.prepare("SELECT data FROM requestDetails WHERE id = ?").get(estimated.requestId).data);
    expect(detail).toMatchObject({ usageSource: "estimated", status: "cancelled" });
    expect(detail).not.toHaveProperty("response");
    expect(detail).not.toHaveProperty("request");
  });

  it("rejects spoofed, truncated, sensitive and precommit input without side effects", async () => {
    vi.mocked(isTrustedPipeCallback).mockReturnValue(false);
    expect((await post(event(1))).status).toBe(404);
    expect(isTrustedPipeCallback).toHaveBeenCalledWith(expect.any(Request), "/internal/usage");
    vi.mocked(isTrustedPipeCallback).mockReturnValue(true);
    expect((await POST(request(JSON.stringify(event(1))))).status).toBe(400);
    expect((await post(event(1, { committed: false, outcome: "cancelled" }))).status).toBe(400);
    expect((await post(event(1, { rawKey: "dont-persist" }))).status).toBe(400);
    expect(getAdapter).not.toHaveBeenCalled();
    expect(count("usageHistory")).toBe(0);
  });

  it("rejects altered replay facts or a different event sharing the same attempt", async () => {
    const first = event(1);
    const alter = { ...first, tokens: { ...first.tokens, output: 123 } };
    const second = { ...first, requestId: "r2", eventId: "r2/a1/final" };
    expect((await post(first, alter)).status).toBe(503);
    expect(count("processedUsageEvents")).toBe(0);
    expect(count("usageHistory")).toBe(0);
    expect((await post(first)).status).toBe(200);
    expect((await post(alter)).status).toBe(503);
    expect((await post(second)).status).toBe(503);
    expect((await post({ ...first, eventId: "wrong/a1/final" })).status).toBe(400);
    expect(count("processedUsageEvents")).toBe(1);
    expect(count("usageHistory")).toBe(1);
    expect((await post(first)).status).toBe(200);
  });

  it("rolls back all accounting if the daily update fails and ACKs only the replay", async () => {
    db.exec("CREATE TRIGGER fail_day BEFORE INSERT ON usageDaily BEGIN SELECT RAISE(ABORT, 'test'); END;");
    const e = event(1);
    const failed = await post(e);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "usage_commit_failed" });
    expect(count("processedUsageEvents")).toBe(0);
    expect(count("usageHistory")).toBe(0);
    expect(count("requestDetails")).toBe(0);
    expect(count("_meta")).toBe(0);
    db.exec("DROP TRIGGER fail_day");
    expect((await post(e)).status).toBe(200);
    expect(count("processedUsageEvents")).toBe(1);
  });
});
