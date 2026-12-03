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

  let closed = false;
  let txDepth = 0;
  function gracefulClose() {
    if (closed) return;
    clearInterval(checkpointTimer);
    // Do not wait for other WAL readers/writers on shutdown.
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {}
    stmtCache.clear();
    db.close();
    closed = true;
  }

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
      const depth = txDepth;
      const sp = `adapter_tx_${depth}`;
      db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
      txDepth++;
      try {
        const result = fn();
        if (result && typeof result.then === "function") {
          throw new TypeError("Transaction function cannot return a promise");
        }
        db.exec(depth === 0 ? "COMMIT" : `RELEASE ${sp}`);
        return result;
      } catch (error) {
        try {
          db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
        } catch { /* SQLite may already have rolled back the transaction. */ }
        throw error;
      } finally {
        txDepth = depth;
      }
    },
    checkpoint() { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {} },
    close: gracefulClose,
    raw: db,
  };
}
