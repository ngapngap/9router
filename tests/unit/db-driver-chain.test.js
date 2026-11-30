// Native SQLite only: Bun uses bun:sqlite; Node uses better-sqlite3 → node:sqlite.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;
const originalNodeVersion = Object.getOwnPropertyDescriptor(process.versions, "node");
const originalBunVersion = Object.getOwnPropertyDescriptor(process.versions, "bun");

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-chain-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  vi.doUnmock("@/lib/db/adapters/bunSqliteAdapter.js");
  vi.doUnmock("@/lib/db/adapters/betterSqliteAdapter.js");
  vi.doUnmock("@/lib/db/adapters/nodeSqliteAdapter.js");
  vi.doUnmock("@/lib/db/migrate.js");
  Object.defineProperty(process.versions, "node", originalNodeVersion);
  if (originalBunVersion) Object.defineProperty(process.versions, "bun", originalBunVersion);
  else delete process.versions.bun;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function unavailableBetterSqlite() {
  vi.doMock("@/lib/db/adapters/betterSqliteAdapter.js", () => {
    throw new Error("simulated unavailable");
  });
}

describe("Driver fallback chain", () => {
  it("uses an available native driver by default", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    expect(["better-sqlite3", "node:sqlite", "bun:sqlite"]).toContain(db.driver);
  });

  it("prefers better-sqlite3 on Node 22 when available", async () => {
    Object.defineProperty(process.versions, "node", { ...originalNodeVersion, value: "22.23.4" });
    const createBetterSqliteAdapter = vi.fn(() => ({ driver: "better-sqlite3" }));
    const createNodeSqliteAdapter = vi.fn();
    vi.doMock("@/lib/db/adapters/betterSqliteAdapter.js", () => ({ createBetterSqliteAdapter }));
    vi.doMock("@/lib/db/adapters/nodeSqliteAdapter.js", () => ({ createNodeSqliteAdapter }));
    vi.doMock("@/lib/db/migrate.js", () => ({ runMigrationOnce: vi.fn() }));

    const { getAdapter } = await import("@/lib/db/driver.js");
    expect((await getAdapter()).driver).toBe("better-sqlite3");
    expect(createBetterSqliteAdapter).toHaveBeenCalledOnce();
    expect(createNodeSqliteAdapter).not.toHaveBeenCalled();
  });

  it("falls back to node:sqlite with async initialization and synchronous persisted operations", async () => {
    unavailableBetterSqlite();
    const { getAdapter, getAdapterSync } = await import("@/lib/db/driver.js");
    expect(() => getAdapterSync()).toThrow("await getAdapter() first");
    const initializing = getAdapter();
    expect(initializing).toBeInstanceOf(Promise);
    const [db, concurrentDb] = await Promise.all([initializing, getAdapter()]);
    expect(db.driver).toBe("node:sqlite");
    expect(concurrentDb).toBe(db);
    expect(getAdapterSync()).toBe(db);

    expect(db.exec("CREATE TABLE driverTest (id INTEGER PRIMARY KEY, label TEXT)")).toBeUndefined();
    const result = db.run("INSERT INTO driverTest (label) VALUES (?)", ["before\0after"]);
    expect(result).toEqual({ changes: 1, lastInsertRowid: 1 });
    expect(db.get("SELECT label FROM driverTest")).toEqual({ label: "beforeafter" });
    expect(db.all("SELECT id FROM driverTest")).toEqual([{ id: 1 }]);
    expect(db.transaction(() => {
      db.run("INSERT INTO driverTest (label) VALUES (?)", ["committed"]);
      return db.transaction(() => 42);
    })).toBe(42);
    expect(() => db.transaction(() => {
      db.run("INSERT INTO driverTest (label) VALUES (?)", ["rolled back"]);
      throw new Error("rollback test");
    })).toThrow("rollback test");
    expect(db.get("SELECT COUNT(*) AS count FROM driverTest").count).toBe(2);

    db.close();
    const { createNodeSqliteAdapter } = await import("@/lib/db/adapters/nodeSqliteAdapter.js");
    const reopened = await createNodeSqliteAdapter(path.join(tempDir, "db", "data.sqlite"));
    try {
      expect(reopened.all("SELECT label FROM driverTest ORDER BY id")).toEqual([
        { label: "beforeafter" },
        { label: "committed" },
      ]);
    } finally {
      reopened.close();
    }
  }, 20000);

  it("skips better-sqlite3 on Node 24+ to avoid an unrecoverable native crash", async () => {
    Object.defineProperty(process.versions, "node", { ...originalNodeVersion, value: "24.0.0" });
    const createBetterSqliteAdapter = vi.fn();
    vi.doMock("@/lib/db/adapters/betterSqliteAdapter.js", () => ({ createBetterSqliteAdapter }));
    const { getAdapter } = await import("@/lib/db/driver.js");
    expect((await getAdapter()).driver).toBe("node:sqlite");
    expect(createBetterSqliteAdapter).not.toHaveBeenCalled();
  });

  it("rejects with actionable runtime guidance when both Node drivers are unavailable", async () => {
    unavailableBetterSqlite();
    vi.doMock("@/lib/db/adapters/nodeSqliteAdapter.js", () => {
      throw new Error("simulated unavailable");
    });
    const { getAdapter, getAdapterSync } = await import("@/lib/db/driver.js");
    await expect(getAdapter()).rejects.toThrow("No SQLite driver available. Use Node.js >=22.13.0");
    expect(() => getAdapterSync()).toThrow("adapter not initialized");
    expect(fs.existsSync(path.join(tempDir, "db", "data.sqlite"))).toBe(false);
  });

  it("uses bun:sqlite under Bun without loading Node drivers", async () => {
    Object.defineProperty(process.versions, "bun", { configurable: true, value: "1.3.0" });
    const createBunSqliteAdapter = vi.fn(async () => ({ driver: "bun:sqlite" }));
    const createBetterSqliteAdapter = vi.fn();
    const createNodeSqliteAdapter = vi.fn();
    vi.doMock("@/lib/db/adapters/bunSqliteAdapter.js", () => ({ createBunSqliteAdapter }));
    vi.doMock("@/lib/db/adapters/betterSqliteAdapter.js", () => ({ createBetterSqliteAdapter }));
    vi.doMock("@/lib/db/adapters/nodeSqliteAdapter.js", () => ({ createNodeSqliteAdapter }));
    vi.doMock("@/lib/db/migrate.js", () => ({ runMigrationOnce: vi.fn() }));

    const { getAdapter } = await import("@/lib/db/driver.js");
    expect((await getAdapter()).driver).toBe("bun:sqlite");
    expect(createBunSqliteAdapter).toHaveBeenCalledOnce();
    expect(createBetterSqliteAdapter).not.toHaveBeenCalled();
    expect(createNodeSqliteAdapter).not.toHaveBeenCalled();
  });
});
