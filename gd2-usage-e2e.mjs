// Disconnected test launcher; no public listener, Next build, or provider transport.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import * as nodeModule from 'node:module';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createNodeSqliteAdapter } from './src/lib/db/adapters/nodeSqliteAdapter.js';
import { MIGRATIONS } from './src/lib/db/migrations/index.js';
import { TABLES } from './src/lib/db/schema.js';
import { decodeUsageAcks, ENDPOINTS, parseResolveHeaders } from './src/lib/goPipe/ipcV1.mjs';
import privatePeer from './src/lib/goPipe/privatePeer.cjs';


let adapter;
export function getAdapter() {
  if (!adapter) throw new Error('isolated SQLite adapter unavailable');
  return adapter;
}

function child(command, args, env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { env, stdio: ['ignore', 'inherit', 'inherit'],
      cwd: new URL('./go-pipe/', import.meta.url), signal: AbortSignal.timeout(120_000), killSignal: 'SIGKILL' });
    proc.once('error', reject);
    proc.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`Go child exited (${code ?? signal})`)));
  });
}

function snapshot(db) {
  const markers = db.prepare('SELECT eventId, factHash FROM processedUsageEvents ORDER BY eventId').all();
  const usage = db.prepare('SELECT attemptId, promptTokens, completionTokens FROM usageHistory ORDER BY attemptId').all();
  const lifetime = db.prepare("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'").get()?.value;
  assert.equal(markers.length, 1);
  assert.equal(markers[0].eventId, 'gd2-e2e/attempt-e2e/final');
  assert.match(markers[0].factHash, /^[0-9a-f]{64}$/u);
  assert.equal(usage.length, 1);
  assert.deepEqual({ ...usage[0] }, { attemptId: 'attempt-e2e', promptTokens: 40, completionTokens: 20 });
  assert.equal(lifetime, '1');
  return markers[0].factHash;
}

async function run() {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.versions.bun ||
      typeof nodeModule.registerHooks !== 'function') {
    throw new Error('requires native Linux Node.js 22.15+ with POSIX Unix-socket ownership and mode checks; no fallback');
  }
  const { DatabaseSync } = await import('node:sqlite');
  const root = await mkdtemp(join(await realpath('/tmp'), 'gd2-e2e-'));
  const socket = join(root, 'peer.sock');
  const dbPath = join(root, 'usage.sqlite');
  let hooks, listener, reader;
  const previousPeer = process.env.NINEROUTER_PEER_TOKEN;
  const ipcToken = randomBytes(24).toString('hex');
  const peerToken = randomBytes(24).toString('hex');
  try {
    await chmod(root, 0o700);
    // Do not import the production driver: it selects paths and adapters outside this export.
    const url = (relative) => new URL(relative, import.meta.url).href;
    const aliases = new Map([
      ['@/lib/auth/trustedPeer.js', url('./src/lib/auth/trustedPeer.js')],
      ['@/lib/goPipe/usage.mjs', url('./src/lib/goPipe/usage.mjs')],
    ]);
    const route = url('./src/app/internal/usage/route.js');
    const repo = url('./src/lib/db/repos/usageRepo.js');
    hooks = nodeModule.registerHooks({ resolve(specifier, context, next) {
      if (aliases.has(specifier) && context.parentURL === route) return { url: aliases.get(specifier), shortCircuit: true };
      if (specifier === 'open-sse/providers/pricing.js' && context.parentURL === repo) {
        return { url: url('./open-sse/providers/pricing.js'), shortCircuit: true };
      }
      const resolved = next(specifier, context);
      if (resolved.url === url('./src/lib/db/driver.js') && context.parentURL?.startsWith(url('./src/lib/db/'))) {
        return { url: import.meta.url, shortCircuit: true };
      }
      return resolved;
    } });
    adapter = await createNodeSqliteAdapter(dbPath);
    adapter.transaction(() => {
      for (const migration of MIGRATIONS) migration.up(adapter);
      for (const def of Object.values(TABLES)) for (const sql of def.indexes ?? []) adapter.exec(sql);
    });
    reader = new DatabaseSync(dbPath, { readOnly: true });
    const { POST } = await import('./src/app/internal/usage/route.js');
    process.env.NINEROUTER_PEER_TOKEN = peerToken;
    const observations = [];
    const attempts = [];
    let callbackError;
    listener = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, privatePeer.createPrivateHandler({
      token: ipcToken, peerToken, endpoints: ENDPOINTS, parseResolveHeaders,
      // Not a general router; only the built-in exact callback targets are admitted.
      isInternalTarget: () => true, stopping: () => false,
      async app(req, res) {
        try {
          assert.equal(req.url, ENDPOINTS.usage);
          assert.equal(req.method, 'POST');
          // No synthetic auth headers: use the exact headers stamped by privatePeer.
          const headers = new Headers();
          for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
          const reply = await POST(new Request(`http://ipc${req.url}`, {
            method: req.method, headers, body: Readable.toWeb(req), duplex: 'half',
          }));
          const payload = Buffer.from(await reply.arrayBuffer());
          const index = attempts.push(reply.status);
          if (index <= 2) {
            assert.equal(reply.status, 200);
            assert.deepEqual(decodeUsageAcks(payload), [{ v: 1, kind: 'usageAck', eventId: 'gd2-e2e/attempt-e2e/final' }]);
            observations.push(snapshot(reader));
          } else {
            assert.equal(index, 3);
            assert.equal(reply.status, 503);
            assert.deepEqual(JSON.parse(payload), { error: 'usage_commit_failed' });
            observations.push(snapshot(reader));
          }
          // Fault injection strictly after authenticated POST, real commit, and independent read.
          if (index === 1) { req.socket.destroy(); return; }
          res.writeHead(reply.status, Object.fromEntries(reply.headers));
          res.end(payload);
        } catch (error) { callbackError ??= error; throw error; }
      },
    }));
    const executable = join(root, 'go-client');
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GOCACHE: join(root, 'go-cache'),
      GOTOOLCHAIN: 'local', GOPROXY: 'off', GOSUMDB: 'off', GOWORK: 'off', GOENV: 'off', CGO_ENABLED: '0' };
    const prebuilt = process.env.GD2_E2E_GO_CLIENT;
    if (prebuilt && !prebuilt.startsWith('/')) throw new Error('GD2_E2E_GO_CLIENT must be an absolute native Linux path');
    if (!prebuilt) await child('go', ['build', '-trimpath', '-o', executable, './cmd/gd2-usage-e2e'], env);
    await privatePeer.listenPrivate(listener, socket);
    try { await child(prebuilt || executable, [], { PATH: env.PATH, GD2_E2E_SOCKET: socket, GD2_E2E_TOKEN: ipcToken }); }
    catch (error) { throw callbackError ?? error; }
    assert.ifError(callbackError);
    assert.deepEqual(attempts, [200, 200, 503]);
    assert.equal(new Set(observations).size, 1);
    reader.close(); reader = undefined;
    adapter.close(); adapter = undefined;
    reader = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(snapshot(reader), observations[0]);
    console.log('PASS: private Unix socket auth, SQLite commit, lost ACK, durable Go replay/compaction, conflict rejection, and reopened SQLite');
  } finally {
    if (previousPeer === undefined) delete process.env.NINEROUTER_PEER_TOKEN;
    else process.env.NINEROUTER_PEER_TOKEN = previousPeer;
    if (listener?.listening) {
      listener.closeAllConnections();
      await new Promise((resolve) => listener.close(resolve));
    }
    hooks?.deregister();
    try { reader?.close(); } finally {
      try { adapter?.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run().catch((error) => { console.error(`gd2 usage e2e: ${error.message}`); process.exitCode = 1; });
}
