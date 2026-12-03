// Standalone, single-session accounting harness. No HTTP listener or auth substitution.
import { mkdtemp, open, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createNodeSqliteAdapter } from './src/lib/db/adapters/nodeSqliteAdapter.js';
import { MIGRATIONS } from './src/lib/db/migrations/index.js';
import { TABLES } from './src/lib/db/schema.js';
import { readUsageBatch } from './src/lib/goPipe/ipcV1.mjs';

const driverURL = new URL('./src/lib/db/driver.js', import.meta.url).href;
const adapterURL = import.meta.url;
const pricingURL = new URL('./open-sse/providers/pricing.js', adapterURL).href;
let adapter;
let active = false;
export const getAdapter = () => {
  if (!adapter) throw new Error('offline adapter not available');
  return adapter;
};

export async function openOfflineAccounting({ maxRecords = 1024 } = {}) {
  if (active || !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 8192) {
    throw new Error('invalid offline accounting session');
  }
  active = true;
  let root, reader, ledger, hooks;
  async function closeResources() {
    const errors = [];
    for (const release of [() => hooks?.deregister(), () => reader?.close(),
      () => adapter?.close(), () => ledger?.close(), () => root && rm(root, { recursive: true, force: true })]) {
      try { await release(); } catch (error) { errors.push(error); }
    }
    adapter = undefined;
    active = false;
    if (errors.length) throw new AggregateError(errors, 'offline accounting cleanup failed');
  }
  try {
    root = await mkdtemp(join(tmpdir(), 'gd2-accounting-'));
    const dbPath = join(root, 'usage.sqlite');
    adapter = await createNodeSqliteAdapter(dbPath);
    adapter.transaction(() => {
      for (const m of MIGRATIONS) m.up(adapter);
      for (const d of Object.values(TABLES)) for (const sql of d.indexes ?? []) adapter.exec(sql);
    });
    reader = new DatabaseSync(dbPath, { readOnly: true });
    ledger = await open(join(root, 'observations.ndjson'), 'wx+', 0o600);
    hooks = registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'open-sse/providers/pricing.js' && context.parentURL ===
          new URL('./src/lib/db/repos/usageRepo.js', adapterURL).href) {
        return { url: pricingURL, shortCircuit: true };
      }
      const result = next(specifier, context);
      if (result.url === driverURL && context.parentURL?.startsWith(new URL('./src/lib/db/', adapterURL).href)) {
        return { url: adapterURL, shortCircuit: true };
      }
      return result;
    } });
    const { persistPipeUsageBatch } = await import('./src/lib/db/repos/usageRepo.js');
    const marker = () => reader.prepare('SELECT factHash FROM processedUsageEvents WHERE eventId = ?');
    const usage = () => reader.prepare('SELECT promptTokens, completionTokens FROM usageHistory WHERE attemptId = ?');
    let busy = false, poisoned = false, ended = false, closed = false, n = 0, offset = 0;
    const requireOpen = () => {
      if (busy || poisoned || ended || closed) throw new Error('offline accounting not ready');
    };
    const snapshot = (file = reader) => ({
      usage: file.prepare('SELECT COUNT(*) AS n FROM usageHistory').get().n,
      markers: file.prepare('SELECT COUNT(*) AS n FROM processedUsageEvents').get().n,
      lifetime: file.prepare("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'").get()?.value ?? '0',
    });
    return {
      async submit(request) {
        requireOpen(); busy = true;
        try {
          let observed;
          let ids;
          try {
            if (request.headers.get('content-type') !== 'application/x-ndjson' || request.headers.has('content-encoding')) {
              throw new Error('invalid offline batch');
            }
            const events = await readUsageBatch(request);
            const validId = (s) => /^[A-Za-z0-9_-]{1,96}$/.test(s);
            const now = Date.now();
            if (!events.length || events.some((e) => !validId(e.requestId) || !validId(e.attemptId) ||
              e.eventId !== `${e.requestId}/${e.attemptId}/final` ||
              e.usageMeta.startedAtMs < now - 8 * 86400000 || e.usageMeta.startedAtMs > now + 300000)) {
              throw new Error('invalid offline batch');
            }
            ids = await persistPipeUsageBatch(events, (rows) => {
              try {
                if (n + rows.length > maxRecords) throw new Error('observation capacity exceeded');
                for (const row of rows) {
                  const actual = usage().get(row.attemptId);
                  if (marker().get(row.eventId)?.factHash !== row.factHash || !actual ||
                    actual.promptTokens !== row.input || actual.completionTokens !== row.output) {
                    throw new Error('committed facts not visible');
                  }
                }
                observed = rows;
              } catch (error) { poisoned = true; throw error; }
            });
          } catch (error) {
            if (poisoned) throw error;
            return { outcome: 'rejected' };
          }
          try {
            if (!observed?.length) throw new Error('commit observation missing');
            const data = Buffer.from(observed.map((row) => JSON.stringify(row) + '\n').join(''));
            const result = await ledger.write(data, 0, data.length, offset);
            if (result.bytesWritten !== data.length) throw new Error('short observation write');
            await ledger.sync();
            offset += data.length;
            n += observed.length;
            return { outcome: 'committed', ids };
          } catch (error) { poisoned = true; throw error; }
        } finally { busy = false; }
      },
      async drain(expected) {
        requireOpen(); busy = true;
        try {
          ended = true;
          if (expected !== n || adapter.raw.isTransaction || !n) throw new Error('unbound accounting drain');
          const before = snapshot();
          reader.close(); reader = undefined;
          adapter.close();
          reader = new DatabaseSync(dbPath, { readOnly: true });
          const reopened = snapshot();
          if (JSON.stringify(before) !== JSON.stringify(reopened)) throw new Error('reopen differs');
          const payload = Buffer.alloc(offset);
          const { bytesRead } = await ledger.read(payload, 0, offset, 0);
          if (bytesRead !== offset) throw new Error('short observation read');
          const records = payload.toString('utf8').trimEnd().split('\n').map(JSON.parse);
          if (records.length !== n || records.some((row) => {
            const actual = usage().get(row.attemptId);
            return marker().get(row.eventId)?.factHash !== row.factHash || !actual ||
              actual.promptTokens !== row.input || actual.completionTokens !== row.output;
          })) throw new Error('reopened committed observations differ');
          return { kind: 'offline-sqlite-accounting-not-gate-evidence', records, reopened };
        } catch (error) { poisoned = true; throw error; }
        finally { busy = false; }
      },
      async close() {
        if (busy) throw new Error('accounting call in progress');
        if (closed) return;
        closed = true;
        await closeResources();
      },
    };
  } catch (error) { await closeResources(); throw error; }
}
