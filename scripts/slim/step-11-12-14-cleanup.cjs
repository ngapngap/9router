#!/usr/bin/env node
// Slim plan — Step 11, 12, 14 (data/config only, no code changes).
// Run with:  node scripts/slim/step-11-12-14-cleanup.cjs [dbPath]
//   dbPath defaults to ~/.9router/db/data.sqlite
//
// Step 11: delete junk provider nodes (chatgpt2api, aiand, mmodiary, bddevlab, zyloo, tokenrouter)
//          from providerNodes / providerConnections. providerNodes is already empty here, so this
//          is a no-op guard; providerConnections junk is removed by provider name.
// Step 12: delete junk combos (glm-5.3, kimi-k3.1-pro) — 0 traffic, models no longer exist.
// Step 14: clear requestDetails (observability buffer; OBSERVABILITY_ENABLED=true but unused).
//
// Safety: makes a backup copy of the DB file next to itself (data.sqlite.pre-slim-<ts>) before
// writing; any error rolls back the transaction.

const path = require("path");
const fs = require("fs");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

const DB = process.argv[2] || path.join(os.homedir(), ".9router", "db", "data.sqlite");
const JUNK_PROVIDERS = ["chatgpt2api", "aiand", "mmodiary", "bddevlab", "zyloo", "tokenrouter"];
const JUNK_COMBOS = ["glm-5.3", "kimi-k3.1-pro"];

if (!fs.existsSync(DB)) {
  console.error(`DB not found: ${DB}`);
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const bak = DB + `.pre-slim-${stamp}`;
fs.copyFileSync(DB, bak);
console.log(`backup -> ${bak}`);

const db = new DatabaseSync(DB);

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
const has = (t) => tables.includes(t);

db.exec("BEGIN");
try {
  // Step 11
  if (has("providerNodes")) {
    const ph = db.prepare("SELECT COUNT(*) c FROM providerNodes").all();
    console.log(`providerNodes rows before: ${ph[0].c}`);
    const junkNodeIds = db
      .prepare(`SELECT id, type, name, data FROM providerNodes WHERE ${JUNK_PROVIDERS.map(() => "data LIKE ?").join(" OR ")}`)
      .all(...JUNK_PROVIDERS.map((p) => `%${p}%`));
    for (const r of junkNodeIds) console.log(`  junk node: ${r.id} ${r.type} ${r.name}`);
    const r1 = db.prepare(`DELETE FROM providerNodes WHERE ${JUNK_PROVIDERS.map(() => "data LIKE ?").join(" OR ")}`).run(...JUNK_PROVIDERS.map((p) => `%${p}%`));
    console.log(`deleted providerNodes rows: ${r1.changes}`);
  }
  if (has("providerConnections")) {
    const junkConns = db.prepare(`SELECT id, provider, name, isActive FROM providerConnections WHERE provider IN (${JUNK_PROVIDERS.map(() => "?").join(",")})`).all(...JUNK_PROVIDERS);
    for (const r of junkConns) console.log(`  junk conn: ${r.id} ${r.provider} ${r.name} active=${r.isActive}`);
    const r2 = db.prepare(`DELETE FROM providerConnections WHERE provider IN (${JUNK_PROVIDERS.map(() => "?").join(",")})`).run(...JUNK_PROVIDERS);
    console.log(`deleted providerConnections rows: ${r2.changes}`);
  }

  // Step 12
  const comboPh = JUNK_COMBOS.map(() => "?").join(",");
  const junkCombos = db.prepare(`SELECT id, name, models FROM combos WHERE name IN (${comboPh})`).all(...JUNK_COMBOS);
  for (const r of junkCombos) console.log(`  junk combo: ${r.id} ${r.name} ${r.models}`);
  const r3 = db.prepare(`DELETE FROM combos WHERE name IN (${comboPh})`).run(...JUNK_COMBOS);
  console.log(`deleted combos rows: ${r3.changes}`);

  // Step 14
  const rdBefore = db.prepare("SELECT COUNT(*) c FROM requestDetails").get().c;
  console.log(`requestDetails rows before: ${rdBefore}`);
  const r4 = db.prepare("DELETE FROM requestDetails").run();
  console.log(`deleted requestDetails rows: ${r4.changes}`);

  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  console.error("FAILED, rolled back:", e.message);
  process.exit(1);
}

console.log("\nremaining combos:", JSON.stringify(db.prepare("SELECT name, models FROM combos").all()));
console.log("remaining requestDetails:", db.prepare("SELECT COUNT(*) c FROM requestDetails").get().c);
console.log("remaining providerConnections:", JSON.stringify(db.prepare("SELECT provider, name, isActive FROM providerConnections ORDER BY provider, priority").all()));
db.close();
