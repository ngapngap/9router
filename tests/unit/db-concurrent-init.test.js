import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, expect } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const adapterUrl = pathToFileURL(path.join(repoRoot, "src/lib/db/adapters/nodeSqliteAdapter.js")).href;
const tableSql = "CREATE TABLE IF NOT EXISTS concurrent_init (id INTEGER PRIMARY KEY, worker TEXT NOT NULL)";
const workerScript = `
  import { createNodeSqliteAdapter } from ${JSON.stringify(adapterUrl)};
  const start = new Promise((resolve) => process.once("message", resolve));
  process.send("ready");
  await start;
  let db;
  try {
    db = await createNodeSqliteAdapter(process.env.TEST_SQLITE_DB);
    db.exec(${JSON.stringify(tableSql)});
    db.run("INSERT INTO concurrent_init(worker) VALUES (?)", [process.pid.toString()]);
  } finally {
    db?.close();
    process.disconnect();
  }
  console.log("initialized");
`;

function startWorker(dbFile, dataDir, script = workerScript) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: repoRoot,
    env: { ...process.env, DATA_DIR: dataDir, TEST_SQLITE_DB: dbFile },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    timeout: 20000,
    killSignal: "SIGKILL",
  });
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  const done = new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("message", (message) => markReady(message === "ready"));
    child.once("error", (error) => {
      stderr += error.stack || error.message;
      markReady(false);
    });
    child.once("close", (code, signal) => {
      markReady(false);
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, ready, done };
}

describe("node:sqlite concurrent initialization and shutdown", () => {
  it.each([
    ["a fresh database", false],
    ["an existing WAL database", true],
  ])("initializes, writes, and closes 16 processes sharing %s without lock failures", async (_label, preinitialized) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-db-init-"));
    const dbFile = path.join(tempDir, "data.sqlite");
    const workerCount = 16;

    try {
      const { DatabaseSync } = await import("node:sqlite");
      if (preinitialized) {
        const db = new DatabaseSync(dbFile);
        try {
          db.exec("PRAGMA journal_mode = WAL;");
          db.exec(tableSql);
        } finally {
          db.close();
        }
      }

      const workers = Array.from({ length: workerCount }, () => startWorker(dbFile, tempDir));
      const ready = await Promise.all(workers.map((worker) => worker.ready));
      workers.forEach((worker, i) => {
        if (ready[i] && worker.child.connected) worker.child.send("start");
      });
      const results = await Promise.all(workers.map((worker) => worker.done));
      const failures = results.filter((result) => result.code !== 0 || result.signal || !result.stdout.includes("initialized"));
      expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);

      const db = new DatabaseSync(dbFile);
      try {
        const { count } = db.prepare("SELECT COUNT(*) AS count FROM concurrent_init").get();
        expect(Number(count)).toBe(workerCount);
        expect(db.prepare("PRAGMA journal_mode").get().journal_mode).toBe("wal");
        expect(db.prepare("PRAGMA integrity_check").get().integrity_check).toBe("ok");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60000);

  it.each([
    ["a held write lock", 5],
    ["an invalid database", 26],
  ])("rejects %s without retrying beyond the initialization budget", async (_label, expectedCode) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-db-init-failure-"));
    const dbFile = path.join(tempDir, "data.sqlite");
    let blocker;
    try {
      if (expectedCode === 5) {
        const { DatabaseSync } = await import("node:sqlite");
        blocker = new DatabaseSync(dbFile);
        blocker.exec("CREATE TABLE locked (id INTEGER); BEGIN IMMEDIATE;");
      } else {
        fs.writeFileSync(dbFile, "not a SQLite database");
      }
      const script = `
        import { createNodeSqliteAdapter } from ${JSON.stringify(adapterUrl)};
        const start = new Promise((resolve) => process.once("message", resolve));
        process.send("ready");
        await start;
        const started = performance.now();
        try {
          const db = await createNodeSqliteAdapter(process.env.TEST_SQLITE_DB);
          db.close();
          throw new Error("initialization unexpectedly succeeded");
        } catch (error) {
          console.log(JSON.stringify({ errcode: error.errcode, elapsed: performance.now() - started }));
        } finally {
          process.disconnect();
        }
      `;
      const worker = startWorker(dbFile, tempDir, script);
      if (await worker.ready) worker.child.send("start");
      const result = await worker.done;
      expect(result.code, result.stderr).toBe(0);
      expect(result.signal).toBeNull();
      const failure = JSON.parse(result.stdout.trim());
      expect(failure.errcode).toBe(expectedCode);
      // The native busy handler and any journal-mode retry share one 5s budget.
      expect(failure.elapsed).toBeLessThan(expectedCode === 5 ? 8000 : 2000);
      if (expectedCode === 5) expect(failure.elapsed).toBeGreaterThanOrEqual(4500);
      expect(result.stderr).not.toContain("[DB]");
    } finally {
      if (blocker) {
        blocker.exec("ROLLBACK;");
        blocker.close();
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30000);
});
