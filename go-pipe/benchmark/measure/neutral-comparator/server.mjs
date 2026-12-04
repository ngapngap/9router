import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { open } from 'node:fs/promises';
import { once } from 'node:events';
import { CASES, DEADLINE_MS, HOST, MAX_BODY, PATH, sha, TOKEN_PREFIX, verifyFrames } from './fixtures.mjs';

const ALLOWED = new Set(['host', 'authorization', 'content-type', 'content-length', 'connection']);
const OBS_LIMIT = 512;

// Same policy, HTTP server, serialization and accounting for every lane.
export async function startServer({ ledger, transform, coalesce, token, jobs }) {
  if (!(jobs instanceof Map) || jobs.size < 1 || jobs.size > OBS_LIMIT) throw new Error('invalid fixture schedule');
  const schedule = new Map(jobs);
  if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX) || token.length !== TOKEN_PREFIX.length + 32 ||
      !/^[a-f0-9]{32}$/.test(token.slice(TOKEN_PREFIX.length))) throw new Error('synthetic token required');
  const auth = Buffer.from(`Bearer ${token}`);
  const handle = await open(ledger, 'wx', 0o600);
  const seen = new Set(), sockets = new Set(), active = new Set();
  const stats = { allowed: 0, denied: 0, outputWrites: 0, outputBytes: 0 };
  let error, port, closed;
  const server = createServer({ requestTimeout: DEADLINE_MS, headersTimeout: DEADLINE_MS, maxHeaderSize: 1024 });
  const respond = (res, status) => {
    if (status < 500) stats.denied++;
    res.writeHead(status, { Connection: 'close', 'Content-Length': '0' });
    res.end();
  };
  async function run(req, res) {
    const headers = req.headersDistinct;
    if (req.method !== 'POST' || req.url !== PATH || req.httpVersion !== '1.1') return respond(res, 404);
    const bearer = Buffer.from(headers.authorization?.[0] ?? '');
    if (headers.authorization?.length !== 1 || bearer.length !== auth.length || !timingSafeEqual(auth, bearer)) return respond(res, 401);
    const length = Number(headers['content-length']?.[0]);
    if (req.socket.remoteAddress !== HOST || headers.host?.length !== 1 || headers.host[0] !== `${HOST}:${port}` ||
        headers['content-length']?.length !== 1 || !Number.isInteger(length) || length < 1 || length > MAX_BODY ||
        headers['content-type']?.length !== 1 || headers['content-type'][0] !== 'application/json' ||
        Object.keys(headers).some((key) => !ALLOWED.has(key))) return respond(res, 400);
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > length) throw new Error('invalid fixture body size');
      chunks.push(chunk);
    }
    if (size !== length) throw new Error('invalid fixture body length');
    let body;
    const raw = Buffer.concat(chunks);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); body = JSON.parse(text); }
    catch { return respond(res, 400); }
    if (body === null || !Object.hasOwn(body, 'id') || !Object.hasOwn(body, 'name') || typeof body.id !== 'string' ||
        body.id.match(/^[a-z0-9-]{1,48}$/)?.[0] !== body.id || typeof body.name !== 'string' ||
        JSON.stringify({ id: body.id, name: body.name }) !== text) return respond(res, 400);
    const { id, name } = body;
    if (!Object.hasOwn(CASES, name) || schedule.get(id) !== name) return respond(res, 422);
    if (seen.has(id) || seen.size === OBS_LIMIT || active.size > 1) return respond(res, 409);
    seen.add(id);
    res.writeHead(200, { Connection: 'close', 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const frames = [], batch = [];
    const digestChunks = [];
    async function write(bytes) {
      stats.outputWrites++;
      stats.outputBytes += bytes.length;
      if (!res.write(bytes)) await once(res, 'drain', { signal: AbortSignal.timeout(DEADLINE_MS) });
    }
    for await (const frame of transform(id, CASES[name])) {
      if (frames.length === 16) throw new Error('fixture transform exceeded frame bound');
      frames.push(frame);
      const record = Buffer.from(`data: ${JSON.stringify(frame)}\n\n`);
      digestChunks.push(record);
      if (coalesce) batch.push(record);
      else await write(record);
    }
    const units = verifyFrames(id, name, frames);
    const terminal = Buffer.from('data: [DONE]\n\n');
    digestChunks.push(terminal);
    // Uniform durable completion: terminal response is not visible until the ledger is synced.
    await handle.appendFile(`${JSON.stringify({ id, name, units, sha256: sha(Buffer.concat(digestChunks)) })}\n`);
    await handle.sync();
    if (coalesce) await write(Buffer.concat([...batch, terminal]));
    else await write(terminal);
    const finished = once(res, 'finish', { signal: AbortSignal.timeout(DEADLINE_MS) });
    res.end();
    await finished;
    stats.allowed++;
  }
  server.on('request', (req, res) => {
    const task = run(req, res).catch((err) => { error ??= err; res.destroy(); });
    active.add(task);
    void task.then(() => active.delete(task));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    const alarm = setTimeout(() => socket.destroy(), DEADLINE_MS);
    socket.once('close', () => { clearTimeout(alarm); sockets.delete(socket); });
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.on('checkContinue', (_req, res) => respond(res, 400));
  server.on('checkExpectation', (_req, res) => respond(res, 400));
  for (const event of ['connect', 'upgrade']) server.on(event, (_req, socket) => socket.destroy());

  try {
    server.listen({ host: HOST, port: 0 });
    await once(server, 'listening');
    port = server.address().port;
    server.on('error', (err) => { error ??= err; });
  } catch (err) {
    await handle.close();
    throw err;
  }
  return {
    port,
    async settle() {
      await Promise.all(active);
      if (error) throw error;
      return { ...stats };
    },
    close() {
      if (closed) return closed;
      closed = new Promise((resolve) => server.close(resolve)).then(async () => {
        await Promise.all(active);
        await handle.close();
      });
      for (const socket of sockets) socket.destroy();
      return closed;
    },
  };
}
