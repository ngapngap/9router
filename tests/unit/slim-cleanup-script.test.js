import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/slim/step-11-12-14-cleanup.cjs", import.meta.url));
const junkProviders = ["chatgpt2api", "aiand", "mmodiary", "bddevlab", "zyloo"];
let tempDir;
let dbPath;
let db;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-slim-cleanup-"));
  dbPath = path.join(tempDir, "fixture.sqlite");
  db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE providerNodes(id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT);
    CREATE TABLE providerConnections(id TEXT PRIMARY KEY, provider TEXT, name TEXT, isActive INTEGER, priority INTEGER);
    CREATE TABLE combos(id TEXT PRIMARY KEY, name TEXT, models TEXT);
    CREATE TABLE requestDetails(id TEXT PRIMARY KEY);
  `);
  for (const provider of [...junkProviders, "tokenrouter"]) {
    db.prepare("INSERT INTO providerNodes VALUES(?, ?, ?, ?)")
      .run(provider, "openai-compatible", provider, JSON.stringify({ prefix: provider, baseUrl: `https://${provider}.example.test/v1` }));
    db.prepare("INSERT INTO providerConnections VALUES(?, ?, ?, ?, ?)")
      .run(provider, provider, provider, provider === "tokenrouter" ? 1 : 0, 1);
  }
  for (const name of ["glm-5.3", "kimi-k3.1-pro", "glm-5.3-flash"]) {
    db.prepare("INSERT INTO combos VALUES(?, ?, ?)").run(name, name, "[\"synthetic/model\"]");
  }
  db.prepare("INSERT INTO requestDetails VALUES(?)").run("old-detail");
});

afterEach(() => {
  db?.close();
  db = null;
  const resolved = path.resolve(tempDir);
  expect(path.dirname(resolved)).toBe(os.tmpdir());
  expect(path.basename(resolved)).toMatch(/^9router-slim-cleanup-/);
  fs.rmSync(resolved, { recursive: true, force: true });
});

function runCleanup(target = dbPath) {
  db.close();
  db = null;
  const result = spawnSync(process.execPath, [script, target], {
    encoding: "utf8",
    timeout: 10000,
    env: { ...process.env, DATA_DIR: tempDir, HOME: tempDir, USERPROFILE: tempDir },
  });
  db = new DatabaseSync(dbPath);
  return result;
}

function backups() {
  return fs.readdirSync(tempDir).filter((name) => name.startsWith("fixture.sqlite.pre-slim-"));
}

describe("opt-in slim data cleanup (isolated SQLite only)", () => {
  it("preserves tokenrouter while removing the five named unused nodes, two combos and details", () => {
    const result = runCleanup();
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(db.prepare("SELECT id FROM providerNodes ORDER BY id").all()).toEqual([{ id: "tokenrouter" }]);
    expect(db.prepare("SELECT provider FROM providerConnections ORDER BY provider").all()).toEqual([{ provider: "tokenrouter" }]);
    expect(db.prepare("SELECT name FROM combos ORDER BY name").all()).toEqual([{ name: "glm-5.3-flash" }]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM requestDetails").get().count).toBe(0);

    expect(backups()).toHaveLength(1);
    const backup = new DatabaseSync(path.join(tempDir, backups()[0]), { readOnly: true });
    try {
      expect(backup.prepare("SELECT COUNT(*) AS count FROM providerNodes").get().count).toBe(6);
      expect(backup.prepare("SELECT COUNT(*) AS count FROM combos").get().count).toBe(3);
      expect(backup.prepare("SELECT COUNT(*) AS count FROM requestDetails").get().count).toBe(1);
    } finally {
      backup.close();
    }
  });

  it("rolls back all deletions when a later cleanup operation fails", () => {
    db.exec("DROP TABLE requestDetails");
    const result = runCleanup();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("FAILED, rolled back:");
    expect(db.prepare("SELECT COUNT(*) AS count FROM providerNodes").get().count).toBe(6);
    expect(db.prepare("SELECT COUNT(*) AS count FROM providerConnections").get().count).toBe(6);
    expect(db.prepare("SELECT COUNT(*) AS count FROM combos").get().count).toBe(3);
    expect(backups()).toHaveLength(1);
  });

  it("refuses a missing explicit database without creating one or a backup", () => {
    const missingPath = path.join(tempDir, "missing.sqlite");
    const result = runCleanup(missingPath);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DB not found:");
    expect(fs.existsSync(missingPath)).toBe(false);
    expect(backups()).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM providerNodes").get().count).toBe(6);
  });
});
