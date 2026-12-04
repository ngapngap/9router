import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from './comparator.mjs';

test('real loopback HTTP: Node, full-frame Node coalescing, and Go over AF_UNIX', { timeout: 150_000 }, async () => {
  const { lanes, goTransport, mode } = await compare({ iterations: 3 });
  assert.match(goTransport, /Linux AF_UNIX/);
  assert.deepEqual(lanes.map((lane) => lane.label), ['fixture-node', 'fixture-node-coalesced', 'fixture-go-uds']);
  assert.deepEqual(lanes.map((lane) => lane.responseWrites), [24, 6, 24]);
  assert.equal(new Set(lanes.map((lane) => lane.semanticDigest)).size, 1);
  for (const lane of lanes) {
    assert.deepEqual(lane.deniedStatuses, [404, 401, 400, 400, 422, 422, 422, 409]);
    assert.equal(lane.requests, 6);
    assert.equal(lane.measuredLedgerRecords, 6);
    assert.equal(lane.ledgerRecords, 7);
    assert(lane.responseBytes > 0);
    if (process.platform === 'win32') assert(!Object.hasOwn(lane, 'elapsedMs'));
    else assert(lane.elapsedMs > 0);
  }
  if (process.platform === 'win32') assert.match(mode, /smoke only/);
});

test('reject invalid workload sizes before starting lanes', async () => {
  for (const iterations of [0, 101, 1.5, '2']) await assert.rejects(compare({ iterations }), /iterations/);
});
