import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { buildWorker, startBridge } from './bridge.mjs';
import { CASES, DEADLINE_MS, HOST, PATH, TOKEN_PREFIX, nodeTransform, sha, verifyFrames } from './fixtures.mjs';
import { startServer } from './server.mjs';

function call(port, token, body, { path = PATH, method = 'POST', headers = {} } = {}) {
  const signal = AbortSignal.timeout(DEADLINE_MS);
  return new Promise((resolve, reject) => {
    const req = request({ hostname: HOST, port, path, method, agent: false, signal, headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      Connection: 'close', ...headers,
    } }, async (res) => {
      try {
        const chunks = [];
        let received = 0;
        for await (const chunk of res) {
          received += chunk.length;
          if (received > 16_384) throw new Error('fixture response exceeded bound');
          chunks.push(chunk);
        }
        assert.equal(res.complete, true);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      } catch (error) { res.destroy(); reject(error); }
    });
    req.on('error', reject);
    req.end(body);
  });
}

function observe(id, name, res) {
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.equal(res.headers['transfer-encoding'], 'chunked');
  const payload = new TextDecoder('utf-8', { fatal: true }).decode(res.body);
  const records = payload.split('\n\n');
  assert.equal(records.pop(), '');
  assert.equal(records.pop(), 'data: [DONE]');
  const frames = records.map((s) => {
    assert(s.startsWith('data: '));
    return JSON.parse(s.slice(6));
  });
  const units = verifyFrames(id, name, frames);
  return { id, name, units, sha256: sha(res.body) };
}

async function lane(dir, label, transform, coalesce, iterations) {
  const token = TOKEN_PREFIX + randomBytes(16).toString('hex');
  const ledger = join(dir, `${label}.jsonl`);
  const jobs = new Map([['warm', 'fruits']]);
  for (let i = 0; i < iterations; i++) for (const name of Object.keys(CASES)) jobs.set(`measured-${i}-${name}`, name);
  const worker = await startServer({ ledger, transform, coalesce, token, jobs });
  const body = (id, name) => JSON.stringify({ id, name });
  const send = (...args) => call(worker.port, token, ...args);
  const expect = async (status, ...args) => {
    const response = await send(...args);
    assert.equal(response.status, status);
    assert.equal(response.body.length, 0);
    return status;
  };
  let actual, states, elapsedMs;
  try {
    const warm = body('warm', 'fruits');
    states = [
      await expect(404, warm, { path: '/fixture/unknown' }),
      await expect(401, warm, { headers: { Authorization: 'Bearer deliberately-invalid' } }),
      await expect(400, warm, { headers: { Cookie: 'fixture-denied' } }),
      await expect(400, '{"id":"bad","name":"fruits","name":"glyphs"}'),
      await expect(422, body('unknown', 'unscheduled')),
      await expect(422, body('unknown', 'fruits')),
      await expect(422, body('warm', 'glyphs')),
    ];
    const warmResponse = await send(warm);
    const warmObs = observe('warm', 'fruits', warmResponse);
    states.push(await expect(409, warm));
    const before = await worker.settle();
    assert.deepEqual(before, { allowed: 1, denied: states.length, outputWrites: coalesce ? 1 : 4,
      outputBytes: warmResponse.body.length });
    const start = performance.now();
    actual = [warmObs];
    for (let i = 0; i < iterations; i++) {
      for (const name of Object.keys(CASES)) {
        const id = `measured-${i}-${name}`;
        actual.push(observe(id, name, await send(body(id, name))));
      }
    }
    const after = await worker.settle();
    elapsedMs = performance.now() - start;
    assert.equal(after.allowed - before.allowed, iterations * Object.keys(CASES).length);
    assert.equal(after.denied, before.denied);
    assert.equal(after.outputWrites - before.outputWrites, (after.allowed - before.allowed) * (coalesce ? 1 : 4));
    states = { deniedStatuses: states, requests: after.allowed - before.allowed, responseWrites: after.outputWrites - before.outputWrites,
      responseBytes: after.outputBytes - before.outputBytes };
  } finally { await worker.close(); }
  const raw = await readFile(ledger, 'utf8');
  assert(raw.endsWith('\n'));
  const recovered = raw.slice(0, -1).split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(recovered, actual, 'independent file read did not match completed client requests');
  return { label, ...states, ledgerRecords: recovered.length, measuredLedgerRecords: recovered.length - 1,
    semanticDigest: sha(JSON.stringify(actual)), elapsedMs };
}

export async function compare({ iterations = 12 } = {}) {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100) throw new Error('iterations must be within 1–100');
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('fixture comparator needs Node 22+');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'neutral-fixture-'));
  const lanes = [];
  try {
    const config = await buildWorker(root);
    lanes.push(await lane(root, 'fixture-node', nodeTransform, false, iterations));
    lanes.push(await lane(root, 'fixture-node-coalesced', nodeTransform, true, iterations));
    const uds = await startBridge(config);
    try { lanes.push(await lane(root, 'fixture-go-uds', uds.transform, false, iterations)); }
    finally { await uds.close(); }
    for (const row of lanes.slice(1)) {
      for (const field of ['requests', 'responseBytes', 'ledgerRecords', 'semanticDigest', 'deniedStatuses']) {
        assert.deepEqual(row[field], lanes[0][field], `fixture parity mismatch: ${field}`);
      }
    }
    const smoke = process.platform === 'win32';
    return { scope: 'provider-neutral fixture comparator only; not gate or application evidence',
      mode: smoke ? 'mixed-platform smoke only; elapsed comparison omitted' : 'local Linux diagnostic wall time; no CPU or gate claim',
      goTransport: config.transport,
      iterations, lanes: lanes.map(({ elapsedMs, ...facts }) => smoke ? facts : { ...facts, elapsedMs }) };
  } finally { await rm(root, { recursive: true, force: true }); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length > 3 || (process.argv[2] !== undefined && !/^[1-9][0-9]{0,2}$/.test(process.argv[2]))) {
      throw new Error('usage: node comparator.mjs [iterations-per-fixture]');
    }
    const options = process.argv[2] === undefined ? {} : { iterations: Number(process.argv[2]) };
    console.log(JSON.stringify(await compare(options), null, 2));
  } catch (error) {
    console.error(`fixture comparator failed: ${error.message}`);
    process.exitCode = 1;
  }
}
