import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const fixture = vi.hoisted(() => ({ adapter: null }));
// Never initialize the process-global driver or open a configured user database.
vi.mock("../../src/lib/db/driver.js", () => ({
  getAdapter: async () => {
    if (!fixture.adapter) throw new Error("Temporary usage database is not initialized");
    return fixture.adapter;
  },
}));

const PERIODS = ["today", "24h", "7d", "all"];
const KEY_A = "sk-team1-alpha-secret-9999";
const KEY_B = "sk-team1-bravo-secret-9999";
const MASK = "sk-team1***9999";
const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime();
const LAST_A = new Date(NOW - 30000).toISOString();
const LAST_B = new Date(NOW - 45000).toISOString();
const identity = (key, model = "audit-model") => createHash("sha256").update(`${key}|${model}|autoclaw`).digest("hex");
let tempDir;
let usage;
let directFetch;
let adapterListeners;
let originalEmit;

function assertSafeResponse(stats) {
  const json = JSON.stringify(stats);
  expect(json).not.toContain(KEY_A);
  expect(json).not.toContain(KEY_B);
  for (const [key, value] of Object.entries(stats.byApiKey)) {
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(value).not.toHaveProperty("apiKey");
  }
}

function storageSnapshot() {
  return {
    history: fixture.adapter.all("SELECT * FROM usageHistory ORDER BY id"),
    daily: fixture.adapter.all("SELECT * FROM usageDaily ORDER BY dateKey"),
    keys: fixture.adapter.all("SELECT * FROM apiKeys ORDER BY id"),
  };
}

async function save(key, timestamp, promptTokens, model = "audit-model") {
  await usage.saveRequestUsage({
    timestamp, provider: "autoclaw", model, connectionId: "synthetic-connection", apiKey: key,
    tokens: { prompt_tokens: promptTokens, completion_tokens: promptTokens / 2, cached_tokens: promptTokens / 10 },
    endpoint: "/v1/chat", status: "ok",
  });
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  directFetch = vi.fn().mockRejectedValue(new Error("Live requests are forbidden in usage attribution tests"));
  vi.stubGlobal("fetch", directFetch);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-attribution-"));
  const { createNodeSqliteAdapter } = await import("../../src/lib/db/adapters/nodeSqliteAdapter.js");
  const { TABLES, buildCreateTableSql } = await import("../../src/lib/db/schema.js");
  adapterListeners = new Map(["beforeExit", "SIGINT", "SIGTERM"].map((event) => [event, new Set(process.listeners(event))]));
  originalEmit = process.emit;
  fixture.adapter = await createNodeSqliteAdapter(path.join(tempDir, "usage.sqlite"));
  process.emit = originalEmit;
  for (const [name, definition] of Object.entries(TABLES)) {
    fixture.adapter.exec(buildCreateTableSql(name, definition));
    for (const index of definition.indexes || []) fixture.adapter.exec(index);
  }
  usage = await import("../../src/lib/db/repos/usageRepo.js");
  for (const [id, key, name] of [["a", KEY_A, "Team Alpha"], ["b", KEY_B, "Team Bravo"]]) {
    fixture.adapter.run("INSERT INTO apiKeys(id, key, name, createdAt) VALUES(?, ?, ?, ?)", [id, key, name, new Date(NOW - 86400000).toISOString()]);
  }
  await save(KEY_A, new Date(NOW - 60000).toISOString(), 10);
  await save(KEY_B, LAST_B, 20);
  await save(KEY_A, LAST_A, 30);
});

afterEach(() => {
  expect(directFetch).not.toHaveBeenCalled();
  fixture.adapter?.close();
  fixture.adapter = null;
  if (originalEmit) process.emit = originalEmit;
  for (const [event, previous] of adapterListeners || []) {
    for (const listener of process.listeners(event)) {
      if (!previous.has(listener)) process.removeListener(event, listener);
    }
  }
  for (const timer of Object.values(global._statsEmitTimers || {})) clearTimeout(timer);
  if (tempDir) {
    // Only remove the exact temporary directory created by this test.
    expect(path.dirname(tempDir)).toBe(os.tmpdir());
    expect(path.basename(tempDir)).toMatch(/^9router-usage-attribution-/);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(PERIODS)("Usage API key attribution (%s)", (period) => {
  it("keeps identical display-mask collisions separate behind opaque response identities", async () => {
    const stats = await usage.getUsageStats(period);
    assertSafeResponse(stats);
    expect(Object.keys(stats.byApiKey).sort()).toEqual([identity(KEY_A), identity(KEY_B)].sort());
    expect(stats.totalRequests).toBe(3);
    expect(stats.byApiKey[identity(KEY_A)]).toMatchObject({
      requests: 2, promptTokens: 40, completionTokens: 20, cachedTokens: 4,
      apiKeyMasked: MASK, apiKeyKey: MASK, keyName: "Team Alpha",
    });
    expect(stats.byApiKey[identity(KEY_B)]).toMatchObject({
      requests: 1, promptTokens: 20, completionTokens: 10, cachedTokens: 2,
      apiKeyMasked: MASK, apiKeyKey: MASK, keyName: "Team Bravo",
    });
  });

  it("preserves each key's precise lastUsed timestamp after aggregation and overlay", async () => {
    const stats = await usage.getUsageStats(period);
    expect(stats.byApiKey[identity(KEY_A)].lastUsed).toBe(LAST_A);
    expect(stats.byApiKey[identity(KEY_B)].lastUsed).toBe(LAST_B);
  });

  it("does not replace or modify raw private history, daily rollup, or key storage", async () => {
    const before = storageSnapshot();
    const day = JSON.parse(before.daily[0].data);
    expect(Object.keys(day.byApiKey).sort()).toEqual([
      `${KEY_A}|audit-model|autoclaw`, `${KEY_B}|audit-model|autoclaw`,
    ].sort());
    expect(Object.values(day.byApiKey).map((entry) => entry.apiKey).sort()).toEqual([KEY_A, KEY_B].sort());
    expect(before.history.map((entry) => entry.apiKey)).toEqual([KEY_A, KEY_B, KEY_A]);
    const stats = await usage.getUsageStats(period);
    assertSafeResponse(stats);
    expect(storageSnapshot()).toEqual(before);
  });
});

describe("Usage API key response boundary", () => {
  it("uses stable identities across repeated calls and live/daily periods", async () => {
    const expected = [identity(KEY_A), identity(KEY_B)].sort();
    for (const period of [...PERIODS, "24h", "all"]) {
      expect(Object.keys((await usage.getUsageStats(period)).byApiKey).sort()).toEqual(expected);
    }
  });

  it("uses only safe masked fallback display names for unregistered keys", async () => {
    fixture.adapter.run("DELETE FROM apiKeys");
    for (const period of PERIODS) {
      const stats = await usage.getUsageStats(period);
      assertSafeResponse(stats);
      expect(Object.values(stats.byApiKey)).toHaveLength(2);
      for (const entry of Object.values(stats.byApiKey)) {
        expect(entry.keyName).toBe(MASK);
        expect(entry.apiKeyMasked).toBe(MASK);
      }
    }
  });

  it("preserves local-no-key display attribution without exposing internal dictionary identities", async () => {
    await save(null, new Date(NOW - 10000).toISOString(), 8);
    for (const period of PERIODS) {
      const stats = await usage.getUsageStats(period);
      assertSafeResponse(stats);
      const entries = Object.values(stats.byApiKey);
      expect(entries).toHaveLength(3);
      expect(entries.find((entry) => entry.apiKeyMasked === null)).toMatchObject({
        requests: 1, promptTokens: 8, keyName: "Local (No API Key)", apiKeyKey: "local-no-key",
      });
    }
  });

  it("keeps distinct model identities separate for the same API credential", async () => {
    await save(KEY_A, new Date(NOW - 10000).toISOString(), 8, "another-model");
    for (const period of PERIODS) {
      const stats = await usage.getUsageStats(period);
      assertSafeResponse(stats);
      expect(Object.keys(stats.byApiKey)).toHaveLength(3);
      expect(stats.byApiKey[identity(KEY_A, "another-model")]).toMatchObject({ requests: 1, promptTokens: 8 });
      expect(stats.byApiKey[identity(KEY_A)].requests).toBe(2);
    }
  });

  it("keeps the history response masked while private storage retains original keys", async () => {
    const history = await usage.getUsageHistory();
    const json = JSON.stringify(history);
    expect(json).not.toContain(KEY_A);
    expect(json).not.toContain(KEY_B);
    for (const entry of history) {
      expect(entry).not.toHaveProperty("apiKey");
      expect(entry.apiKeyMasked).toBe(MASK);
    }
    expect(storageSnapshot().history.map((entry) => entry.apiKey)).toEqual([KEY_A, KEY_B, KEY_A]);
  });
});
