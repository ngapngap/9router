import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, latestVersion } from './src/lib/db/migrations/index.js';
const db = new DatabaseSync(':memory:');
assert.equal(latestVersion(), 4);
for (const m of MIGRATIONS) m.up(db);
assert.ok(db.prepare('PRAGMA table_info(processedUsageEvents)').all().some(x => x.name === 'factHash'));
console.log('migration to version 4 including factHash: pass');
db.close();
