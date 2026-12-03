import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openOfflineAccounting } from './offline-accounting.mjs';

function event(suffix, attempt = suffix) {
  return {
    v: 1, kind: 'pipeUsage', eventId: `bench-${suffix}/attempt-${attempt}/final`,
    requestId: `bench-${suffix}`, attemptId: `attempt-${attempt}`,
    outcome: 'completed', usageSource: 'reported', committed: true, truncated: false,
    tokens: { input: 40, output: 20, cachedInput: 5, cacheCreation: 2, reasoningOutput: 3 },
    usageMeta: { provider: 'autoclaw', model: 'fixture-model', connectionId: 'fixture-connection',
      apiKeyId: null, endpoint: '/v1/responses', startedAtMs: Date.now() },
  };
}
function batch(...events) {
  return new Request('http://fixture.invalid/internal/usage', { method: 'POST',
    headers: { 'content-type': 'application/x-ndjson' },
    body: events.map((e) => JSON.stringify(e) + '\n').join('') });
}

test('native SQLite commit, replay, atomic conflict, and reopened accounting', async () => {
  const s = await openOfflineAccounting();
  try {
    const a = event('a');
    assert.deepEqual(await s.submit(batch(a)), { outcome: 'committed', ids: [a.eventId] });
    assert.deepEqual(await s.submit(batch(a, a)), { outcome: 'committed', ids: [a.eventId] });
    const changed = { ...a, tokens: { ...a.tokens, output: 21 } };
    assert.deepEqual(await s.submit(batch(event('rolled-back'), changed)), { outcome: 'rejected' });
    assert.deepEqual(await s.submit(batch(event('collision', 'a'))), { outcome: 'rejected' });
    const result = await s.drain(2);
    assert.deepEqual(result.reopened, { usage: 1, markers: 1, lifetime: '1' });
    assert.deepEqual(result.records.map(({ outcome, input, output }) => [outcome, input, output]),
      [['inserted', 40, 20], ['replayed', 40, 20]]);
    assert.equal(result.records[0].factHash, result.records[1].factHash);
    assert.equal(result.kind, 'offline-sqlite-accounting-not-gate-evidence');
    await assert.rejects(s.submit(batch(a)), /not ready/);
  } finally { await s.close(); }
});

test('observer capacity failure withholds acknowledgment and poisons publication', async () => {
  const s = await openOfflineAccounting({ maxRecords: 1 });
  try {
    assert.equal((await s.submit(batch(event('a')))).outcome, 'committed');
    await assert.rejects(s.submit(batch(event('b'))), /capacity/);
    await assert.rejects(s.drain(1), /not ready/);
  } finally { await s.close(); }
});

test('ledger sync failure withholds success after the real SQLite commit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gd2-ledger-test-'));
  let probe, s, injected;
  try {
    probe = await open(join(root, 'probe'), 'wx');
    s = await openOfflineAccounting();
    injected = t.mock.method(Object.getPrototypeOf(probe), 'sync', async () => {
      throw new Error('injected ledger failure');
    });
    await assert.rejects(s.submit(batch(event('a'))), /injected ledger failure/);
    assert.equal(injected.mock.callCount(), 1);
    await assert.rejects(s.drain(1), /not ready/);
  } finally {
    injected?.mock.restore();
    await s?.close();
    await probe?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid drain cannot be retried with a different count', async () => {
  const s = await openOfflineAccounting();
  try {
    assert.equal((await s.submit(batch(event('a')))).outcome, 'committed');
    await assert.rejects(s.drain(0), /unbound/);
    await assert.rejects(s.drain(1), /not ready/);
  } finally { await s.close(); }
});
