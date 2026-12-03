// Verify schema migration chain runs correctly across versions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mig-"));
  process.env.DATA_DIR = tempDir;
  // Reset global singleton so each test gets fresh adapter pointed at tempDir
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  // Close adapter to release file handles before rm
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("Schema migrations", () => {
  it("fresh DB → applies migrations & stamps schemaVersion", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { latestVersion } = await import("@/lib/db/migrations/index.js");
    const db = await getAdapter();
    const row = db.get(`SELECT value FROM _meta WHERE key='schemaVersion'`);
    expect(parseInt(row.value, 10)).toBe(latestVersion());

    const tables = db.all(`SELECT name FROM sqlite_master WHERE type='table'`).map(t => t.name);
    expect(tables).toEqual(expect.arrayContaining([
      "_meta", "settings", "providerConnections", "providerNodes",
      "proxyPools", "apiKeys", "combos", "kv", "usageHistory", "usageDaily", "requestDetails",
    ]));
  });

  it("existing DB at older schemaVersion → re-applies pending migrations on restart", async () => {
    // 1st boot
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, ['{"foo":"bar"}']);
    db.run(`UPDATE _meta SET value = '0' WHERE key = 'schemaVersion'`);
    db.close?.();

    // 2nd boot: full reset to simulate process restart
    delete global._dbAdapter;
    vi.resetModules();
    const { getAdapter: getAdapter2 } = await import("@/lib/db/driver.js");
    const { latestVersion } = await import("@/lib/db/migrations/index.js");
    const db2 = await getAdapter2();
    const row = db2.get(`SELECT value FROM _meta WHERE key='schemaVersion'`);
    expect(parseInt(row.value, 10)).toBe(latestVersion());

    const settings = db2.get(`SELECT data FROM settings WHERE id=1`);
    expect(JSON.parse(settings.data)).toEqual({ foo: "bar" });
  });

  it.each(["0", "1"])("upgrades pre-attempt usage at migration version %s without reinterpreting equal legacy rows", async (version) => {
    const { TABLES, buildCreateTableSql } = await import("@/lib/db/schema.js");
    const oldColumns = { ...TABLES.usageHistory.columns };
    delete oldColumns.attemptId;
    fs.mkdirSync(path.join(tempDir, "db"));
    const oldDb = new DatabaseSync(path.join(tempDir, "db", "data.sqlite"));
    const timestamp = "2026-12-02T12:00:00";
    try {
      oldDb.exec(buildCreateTableSql("_meta", TABLES._meta));
      oldDb.exec(buildCreateTableSql("usageHistory", { columns: oldColumns }));
      oldDb.exec(`INSERT INTO _meta(key, value) VALUES ('backupSchemaVersion', '2'), ('totalRequestsLifetime', '2')`);
      if (version !== "0") oldDb.prepare(`INSERT INTO _meta(key, value) VALUES ('schemaVersion', ?)`).run(version);
      const insert = oldDb.prepare(`INSERT INTO usageHistory(timestamp, provider, model, promptTokens, completionTokens) VALUES(?, 'mock', 'model', 10, 2)`);
      insert.run(timestamp);
      insert.run(timestamp);
    } finally {
      oldDb.close();
    }

    const { getAdapter } = await import("@/lib/db/driver.js");
    const { getUsageHistory, saveRequestUsage, flushUsageQueue } = await import("@/lib/db/repos/usageRepo.js");
    const db = await getAdapter();
    const entry = { attemptId: "new-attempt", timestamp, provider: "mock", model: "model", tokens: { prompt_tokens: 10, completion_tokens: 2 } };
    const writes = [saveRequestUsage(entry), saveRequestUsage(entry)];
    await flushUsageQueue();
    await Promise.all(writes);

    expect(db.all(`SELECT id, attemptId FROM usageHistory ORDER BY id`)).toEqual([
      { id: 1, attemptId: null }, { id: 2, attemptId: null }, { id: 3, attemptId: "new-attempt" },
    ]);
    expect(db.get(`SELECT value FROM _meta WHERE key='totalRequestsLifetime'`).value).toBe("3");
    const history = await getUsageHistory();
    expect(history).toHaveLength(3);
    for (const row of history) expect(row).not.toHaveProperty("attemptId");
  });

  it("fresh DB + legacy db.json → imports data automatically", async () => {
    // Simulate user upgrading: place legacy JSON in DATA_DIR before first boot
    const legacy = {
      settings: { foo: "legacy-value" },
      apiKeys: [{ id: "k1", key: "abc", name: "test", createdAt: new Date().toISOString() }],
      modelAliases: { "gpt-4": "gpt-4-turbo" },
    };
    fs.writeFileSync(path.join(tempDir, "db.json"), JSON.stringify(legacy));

    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();

    const settings = db.get(`SELECT data FROM settings WHERE id=1`);
    expect(JSON.parse(settings.data)).toEqual({ foo: "legacy-value" });

    const keys = db.all(`SELECT * FROM apiKeys`);
    expect(keys).toHaveLength(1);
    expect(keys[0].key).toBe("abc");

    const aliases = db.all(`SELECT * FROM kv WHERE scope='modelAliases'`);
    expect(aliases).toHaveLength(1);
  });

  it("imports identical legacy JSON usage rows without inventing attempt IDs", async () => {
    const historical = { timestamp: "2026-12-02T12:00:00", provider: "mock", model: "model", tokens: { prompt_tokens: 10, completion_tokens: 2 } };
    fs.writeFileSync(path.join(tempDir, "usage.json"), JSON.stringify({ history: [historical, historical], totalRequestsLifetime: 2 }));
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    expect(db.all(`SELECT attemptId, promptTokens, completionTokens FROM usageHistory ORDER BY id`)).toEqual([
      { attemptId: null, promptTokens: 10, completionTokens: 2 },
      { attemptId: null, promptTokens: 10, completionTokens: 2 },
    ]);
    expect(db.get(`SELECT value FROM _meta WHERE key='totalRequestsLifetime'`).value).toBe("2");
  });

  it("auto-sync re-creates missing index when DB lacks it", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    db.exec(`DROP INDEX IF EXISTS idx_pn_type`);
    expect(db.all(`PRAGMA index_list(providerNodes)`).map(i => i.name)).not.toContain("idx_pn_type");
    db.close?.();

    delete global._dbAdapter;
    vi.resetModules();
    const { getAdapter: getAdapter2 } = await import("@/lib/db/driver.js");
    const db2 = await getAdapter2();
    const idx = db2.all(`PRAGMA index_list(providerNodes)`).map(i => i.name);
    expect(idx).toContain("idx_pn_type");
  });
});
