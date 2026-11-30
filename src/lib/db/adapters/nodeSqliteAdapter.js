// Built-in node:sqlite adapter — flag-free in Node >= 22.13.0.
// No native build, no npm install. API mirrors betterSqliteAdapter.
import { setTimeout as delay } from "node:timers/promises";
import { PRAGMA_SQL } from "../schema.js";

const CHECKPOINT_INTERVAL_MS = 60 * 1000;
const BUSY_TIMEOUT_MS = 5000;
const INIT_RETRY_DELAY_MS = 25;

export async function createNodeSqliteAdapter(filePath) {
  // Suppress "ExperimentalWarning: SQLite is an experimental feature" from node:sqlite.
  // Stable enough for production use as of Node 22.x (RC quality).
  const origEmit = process.emit;
  process.emit = function (name, data, ...rest) {
    if (name === "warning" && data?.name === "ExperimentalWarning" && /SQLite/i.test(data.message || "")) {
      return false;
    }
    return origEmit.call(process, name, data, ...rest);
  };

  // Dynamic import — flag-free on supported Node >=22.13; driver.js reports failure if unavailable.
  const sqlite = await import("node:sqlite");
  const Database = sqlite.DatabaseSync;
  const db = new Database(filePath);

  // Configure the busy handler before WAL setup. SQLite can still reject a
  // concurrent journal-mode lock upgrade immediately, bypassing that handler.
  // Retry only initialization's SQLITE_BUSY, within the same bounded budget.
  try {
    const deadline = performance.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
      db.exec(`PRAGMA busy_timeout = ${remaining};`);
      try {
        db.exec(PRAGMA_SQL);
        break;
      } catch (error) {
        const timeLeft = deadline - performance.now();
        if ((error.errcode & 0xff) !== 5 || timeLeft <= 0) throw error;
        await delay(Math.min(INIT_RETRY_DELAY_MS, timeLeft));
      }
    }
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }

  const stmtCache = new Map();
  function prepare(sql) {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  // Periodic WAL checkpoint to keep -wal/-shm small
  const checkpointTimer = setInterval(() => {
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  }, CHECKPOINT_INTERVAL_MS);
  if (typeof checkpointTimer.unref === "function") checkpointTimer.unref();

  function gracefulClose() {
    // Other processes may still be writing; TRUNCATE waits for them while holding
    // the checkpoint lock and can make their 5s busy timeouts expire on shutdown.
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {}
    try { stmtCache.clear(); } catch {}
    try { db.close(); } catch {}
  }
  const onShutdown = () => gracefulClose();
  process.once("beforeExit", onShutdown);
  process.once("SIGINT", () => { onShutdown(); process.exit(0); });
  process.once("SIGTERM", () => { onShutdown(); process.exit(0); });

  return {
    driver: "node:sqlite",
    run(sql, params = []) {
      const r = prepare(sql).run(...params);
      return { changes: Number(r.changes ?? 0), lastInsertRowid: Number(r.lastInsertRowid ?? 0) };
    },
    get(sql, params = []) {
      return prepare(sql).get(...params);
    },
    all(sql, params = []) {
      return prepare(sql).all(...params);
    },
    exec(sql) { return db.exec(sql); },
    transaction(fn) {
      // node:sqlite has no transaction wrapper. Use SAVEPOINT for nested support.
      const sp = `sp_${Math.random().toString(36).slice(2)}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const r = fn();
        db.exec(`RELEASE ${sp}`);
        return r;
      } catch (e) {
        try { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); } catch {}
        throw e;
      }
    },
    checkpoint() { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {} },
    close() {
      clearInterval(checkpointTimer);
      gracefulClose();
    },
    raw: db,
  };
}
