import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createBetterSqliteAdapter } from "../../src/lib/db/adapters/betterSqliteAdapter.js";

test("better-sqlite3 reserves the writer before the callback, nests, and closes under contention", () => {
  const dir = mkdtempSync(join(tmpdir(), "9router-better-sqlite-"));
  const file = join(dir, "db.sqlite");
  const app = createBetterSqliteAdapter(file);
  const peer = new Database(file);
  try {
    peer.pragma("busy_timeout = 0");
    app.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    app.transaction(() => {
      assert.throws(() => peer.exec("BEGIN IMMEDIATE"), { code: "SQLITE_BUSY" });
      app.run("INSERT INTO t VALUES (1)");
      assert.throws(() => app.transaction(() => {
        app.run("INSERT INTO t VALUES (2)");
        throw new Error("inner");
      }), /inner/);
      assert.equal(app.transaction(() => app.run("INSERT INTO t VALUES (3)").changes), 1);
    });
    assert.throws(() => app.transaction(() => {
      app.run("INSERT INTO t VALUES (4)");
      throw new Error("outer");
    }), /outer/);
    assert.deepEqual(app.all("SELECT id FROM t"), [{ id: 1 }, { id: 3 }]);

    const checkpoints = [];
    const pragma = app.raw.pragma.bind(app.raw);
    app.raw.pragma = (sql) => { checkpoints.push(sql); return pragma(sql); };
    peer.exec("BEGIN IMMEDIATE");
    app.close();
    app.close();
    assert.deepEqual(checkpoints, ["wal_checkpoint(PASSIVE)"]);
    peer.exec("INSERT INTO t VALUES (5); COMMIT;");
  } finally {
    app.close();
    peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
