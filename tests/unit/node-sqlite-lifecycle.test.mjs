import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";

const isBusy = (error) => (error.errcode & 0xff) === 5;

test("node:sqlite uses an outer writer lock and nested savepoints, then closes with PASSIVE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "9router-node-sqlite-"));
  const file = join(dir, "db.sqlite");
  const app = await createNodeSqliteAdapter(file);
  const peer = await createNodeSqliteAdapter(file);
  try {
    app.exec("PRAGMA busy_timeout = 0; CREATE TABLE t (id INTEGER PRIMARY KEY)");
    peer.exec("PRAGMA busy_timeout = 0");
    const begin = () => peer.exec("BEGIN IMMEDIATE");
    begin();
    assert.throws(() => app.transaction(() => assert.fail("callback entered before acquiring lock")), isBusy);
    peer.exec("ROLLBACK");
    app.transaction(() => {
      assert.throws(begin, isBusy);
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
    assert.throws(() => app.transaction(() => Promise.resolve()), /cannot return a promise/);
    assert.equal(app.transaction(() => app.run("INSERT INTO t VALUES (5)").changes), 1);
    assert.deepEqual(app.all("SELECT id FROM t").map(({ id }) => id), [1, 3, 5]);
    // Failed COMMIT should roll back and leave the next call at depth zero.
    app.exec("CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (id REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)");
    assert.throws(() => app.transaction(() => app.run("INSERT INTO c VALUES (1)")), /FOREIGN KEY/);
    app.transaction(() => assert.throws(begin, isBusy));

    const sql = [];
    const exec = app.raw.exec.bind(app.raw);
    app.raw.exec = (text) => { sql.push(text); return exec(text); };
    begin();
    app.close();
    app.close();
    assert.deepEqual(sql, ["PRAGMA wal_checkpoint(PASSIVE)"]);
    peer.exec("INSERT INTO t VALUES (6); COMMIT;");
  } finally {
    app.close();
    peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
