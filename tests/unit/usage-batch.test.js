import { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/db/driver.js", () => ({ getAdapter: vi.fn() }));
vi.mock("../../src/lib/db/repos/pricingRepo.js", () => ({ getPricingForModel: vi.fn(async () => null) }));

import { getAdapter } from "../../src/lib/db/driver.js";
import { TABLES, buildCreateTableSql } from "../../src/lib/db/schema.js";
import { flushUsageQueue, saveRequestUsage, statsEmitter } from "../../src/lib/db/repos/usageRepo.js";

const entry = (model, timestamp, extra = {}) => ({
  provider: "mock", model, timestamp, connectionId: "mock-connection",
  tokens: { prompt_tokens: 10, completion_tokens: 2 }, ...extra,
});
const dates = ["2026-12-01T12:00:00", "2026-12-02T12:00:00"];
let db, adapter;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  db = new DatabaseSync(":memory:");
  for (const name of ["usageHistory", "usageDaily", "_meta"]) {
    db.exec(buildCreateTableSql(name, TABLES[name]));
    for (const index of TABLES[name].indexes || []) db.exec(index);
  }
  adapter = {
    get: (sql, params = []) => db.prepare(sql).get(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params),
    transaction: vi.fn((fn) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }),
  };
  vi.mocked(getAdapter).mockResolvedValue(adapter);
});

afterEach(async () => {
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  statsEmitter.removeAllListeners("update");
  db.close();
});

const rows = () => db.prepare("SELECT model, endpoint FROM usageHistory ORDER BY id").all();
const daily = () => db.prepare("SELECT data FROM usageDaily ORDER BY dateKey").all().map((row) => JSON.parse(row.data));
const lifetime = () => Number(db.prepare("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'").get()?.value ?? 0);

describe("date-batched usage commits", () => {
  it("coalesces by date, deduplicates within the transaction and notifies only after commit", async () => {
    const update = vi.fn(() => expect(lifetime()).toBe(3));
    statsEmitter.on("update", update);
    const writes = [
      saveRequestUsage(entry("a", dates[0], { attemptId: "attempt-a" })),
      saveRequestUsage(entry("other-date", dates[1])),
      saveRequestUsage(entry("a", dates[0], { attemptId: "attempt-a", endpoint: "/mock" })),
      saveRequestUsage(entry("b", dates[0])),
    ];
    expect(rows()).toEqual([]);
    await flushUsageQueue();
    await Promise.all(writes);
    expect(adapter.transaction).toHaveBeenCalledTimes(2);
    expect(rows()).toEqual([
      { model: "a", endpoint: "/mock" }, { model: "b", endpoint: null }, { model: "other-date", endpoint: null },
    ]);
    expect(daily().map(({ requests, promptTokens, completionTokens }) => [requests, promptTokens, completionTokens])).toEqual([[2, 20, 4], [1, 10, 2]]);
    expect(lifetime()).toBe(3);
    expect(update).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(update).toHaveBeenCalledOnce();
  });

  it("preserves same-millisecond equal-token attempts and suppresses a replay after a separate flush", async () => {
    const attempt = entry("same-model", dates[0], { attemptId: "attempt-one", endpoint: "/one" });
    const writes = [saveRequestUsage(attempt), saveRequestUsage({ ...attempt, attemptId: "attempt-two" })];
    await flushUsageQueue();
    await Promise.all(writes);
    await vi.advanceTimersByTimeAsync(250);

    const update = vi.fn();
    statsEmitter.on("update", update);
    const replay = saveRequestUsage({ ...attempt, timestamp: dates[1], endpoint: "/replay" });
    await flushUsageQueue();
    await replay;
    await vi.advanceTimersByTimeAsync(250);

    expect(db.prepare("SELECT attemptId, timestamp, endpoint FROM usageHistory ORDER BY id").all()).toEqual([
      { attemptId: "attempt-one", timestamp: dates[0], endpoint: "/one" },
      { attemptId: "attempt-two", timestamp: dates[0], endpoint: "/one" },
    ]);
    expect(daily().map(({ requests, promptTokens, completionTokens }) => [requests, promptTokens, completionTokens])).toEqual([[2, 20, 4]]);
    expect(lifetime()).toBe(2);
    expect(update).not.toHaveBeenCalled();
  });

  it("accepts identical unkeyed writes independently rather than guessing their identity", async () => {
    const writes = [saveRequestUsage(entry("legacy", dates[0])), saveRequestUsage(entry("legacy", dates[0]))];
    await flushUsageQueue();
    await Promise.all(writes);
    expect(db.prepare("SELECT attemptId FROM usageHistory ORDER BY id").all()).toEqual([{ attemptId: null }, { attemptId: null }]);
    expect(daily()[0].requests).toBe(2);
    expect(lifetime()).toBe(2);
  });

  it("rolls back the whole date group on a daily write failure and never announces it", async () => {
    const update = vi.fn();
    statsEmitter.on("update", update);
    db.exec("CREATE TRIGGER mock_daily_failure BEFORE INSERT ON usageDaily BEGIN SELECT RAISE(ABORT, 'mock failure'); END;");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const writes = [saveRequestUsage(entry("a", dates[0])), saveRequestUsage(entry("b", dates[0]))];
      await expect(flushUsageQueue()).rejects.toThrow("Usage queue drain failed");
      await Promise.all(writes);
      expect(rows()).toEqual([]);
      expect(daily()).toEqual([]);
      expect(lifetime()).toBe(0);
      await vi.advanceTimersByTimeAsync(250);
      expect(update).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("limits transaction size when accepting more than one batch in a single turn", async () => {
    const writes = Array.from({ length: 130 }, (_, index) => saveRequestUsage(entry(`m${index}`, dates[0])));
    await flushUsageQueue();
    await Promise.all(writes);
    expect(adapter.transaction.mock.results.map((result) => result.value.length)).toEqual([64, 64, 2]);
    expect(rows()).toHaveLength(130);
    expect(daily()[0].requests).toBe(130);
    expect(lifetime()).toBe(130);
  });
});
