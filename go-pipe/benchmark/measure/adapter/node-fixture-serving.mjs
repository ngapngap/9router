import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fullMatch, LOOPBACK, MAX_BYTES, openFixtureUpstream, REQUEST_ID, SHA, validPort } from "./node-fixture-upstream.mjs";

const PHASES = ["warmup", "measured"];
const ROUTES = new Set(["autoclaw-direct", "chat-responses"]);
const TOKEN = /^benchmark-fixture-[a-f0-9]{32}$/;
const CASE_ID = /^[a-z][a-z0-9-]{0,79}$/;
const PATH = "/fixture/v1/diagnostic";
const LIMIT = 10_000;
const MAX_TOTAL_READS = 1_000_000;
const IO_MS = 10_000;
const HEADERS = new Set(["host", "content-length", "authorization", "x-benchmark-request-id", "connection", "accept", "accept-encoding", "user-agent"]);

function check(ok, message) {
  if (!ok) throw new Error(message);
}

/** Diagnostic passthrough only: no application, proxy, provider, DB or gate adapter. */
export async function startSyntheticNodeFixture({ upstreamPort, syntheticToken, cases, schedules }) {
  check(validPort(upstreamPort) && fullMatch(TOKEN, syntheticToken), "invalid local fixture configuration");
  check(cases instanceof Map && cases.size > 0 && cases.size <= LIMIT, "invalid fixture cases");
  const fixtures = new Map();
  for (const [id, item] of cases) {
    check(fullMatch(CASE_ID, id) && item?.origin === "synthetic" && ROUTES.has(item.route) &&
      Number.isInteger(item.bytes) && item.bytes > 0 && item.bytes <= MAX_BYTES && fullMatch(SHA, item.sha256),
    "invalid synthetic fixture case");
    fixtures.set(id, { case: id, route: item.route, bytes: item.bytes, sha256: item.sha256 });
  }
  const expected = new Map();
  const scheduled = new Map();
  for (const phase of PHASES) {
    const rows = schedules?.[phase];
    check(rows instanceof Map && rows.size > 0 && rows.size <= LIMIT, "invalid fixture phase schedule");
    scheduled.set(phase, [...rows.keys()]);
    for (const [id, fixture] of rows) {
      check(fullMatch(REQUEST_ID, id) && !expected.has(id) && fixtures.has(fixture), "invalid scheduled fixture ID");
      expected.set(id, { phase, fixture: fixtures.get(fixture) });
    }
  }

  const bearer = Buffer.from(`Bearer ${syntheticToken}`);
  const sockets = new Set(), pending = new Set(), active = new Set(), seen = new Set(), completed = new Map();
  let port, phase, next = 0, reads = 0, failed = false, closing, sealed = false;
  function authorized(value) {
    if (value?.length !== 1 || value[0].length !== bearer.length) return false;
    const supplied = Buffer.from(value[0]);
    return supplied.length === bearer.length && timingSafeEqual(bearer, supplied);
  }
  function reject(res, code) {
    res.writeHead(code, { Connection: "close", "Content-Length": "0" });
    res.end();
  }
  async function handle(req, res) {
    const headers = req.headersDistinct;
    if (req.socket.remoteAddress !== LOOPBACK || req.method !== "POST" || req.url !== PATH || req.httpVersion !== "1.1") {
      reject(res, 404);
      return;
    }
    if (!authorized(headers.authorization)) {
      reject(res, 401);
      return;
    }
    const id = headers["x-benchmark-request-id"]?.[0];
    if (headers.host?.length !== 1 || headers.host[0] !== `${LOOPBACK}:${port}` ||
        headers["content-length"]?.length !== 1 || headers["content-length"][0] !== "0" ||
        headers["x-benchmark-request-id"]?.length !== 1 || !fullMatch(REQUEST_ID, id) ||
        Object.keys(headers).some((k) => !HEADERS.has(k))) {
      reject(res, 400);
      return;
    }
    const entry = expected.get(id);
    if (!entry || failed || sealed || closing || entry.phase !== phase || seen.has(id)) {
      if (entry && !sealed && !closing) failed = true;
      reject(res, 409);
      return;
    }
    seen.add(id);
    active.add(id);
    const stopped = new AbortController();
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(IO_MS)]);
    res.once("close", () => { if (!res.writableFinished) stopped.abort(); });
    let upstream;
    try {
      upstream = await openFixtureUpstream({ port: upstreamPort, id, expected: entry.fixture, signal,
        onRead() { check(++reads <= MAX_TOTAL_READS, "fixture read budget exhausted"); },
      });
      res.writeHead(200, { Connection: "close", "Cache-Control": "no-store", "Content-Type": "text/event-stream" });
      await pipeline(Readable.fromWeb(upstream.response.body), res, { signal });
      const observed = upstream.observation();
      check(observed && res.writableFinished, "fixture request did not finish");
      completed.set(id, { id, phase, case: entry.fixture.case, route: entry.fixture.route, ...observed });
    } catch {
      failed = true;
      if (!res.headersSent && !res.destroyed) reject(res, 502);
      else res.destroy();
    } finally {
      upstream?.close();
      active.delete(id);
    }
  }
  const server = createServer({ requestTimeout: IO_MS, headersTimeout: IO_MS, maxHeaderSize: 4096 }, (req, res) => {
    const task = handle(req, res).catch(() => { failed = true; res.destroy(); });
    pending.add(task);
    void task.then(() => pending.delete(task));
  });
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 1;
  server.on("connection", (socket) => {
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), IO_MS);
    socket.once("close", () => { clearTimeout(deadline); sockets.delete(socket); });
  });
  server.on("checkContinue", (_req, res) => reject(res, 400));
  server.on("checkExpectation", (_req, res) => reject(res, 400));
  for (const event of ["upgrade", "connect"]) server.on(event, (_req, socket) => socket.destroy());
  await new Promise((resolve, rejectStart) => {
    server.once("error", rejectStart);
    server.listen({ host: LOOPBACK, port: 0, exclusive: true }, () => {
      server.removeListener("error", rejectStart);
      server.on("error", () => { failed = true; });
      port = server.address().port;
      resolve();
    });
  });
  return Object.freeze({
    port,
    open(nextPhase) {
      check(!failed && !closing && !sealed && phase === undefined && next < PHASES.length && nextPhase === PHASES[next], "invalid fixture open");
      phase = nextPhase;
    },
    drain(currentPhase) {
      check(!failed && !closing && !sealed && phase === currentPhase && PHASES[next] === currentPhase &&
        active.size === 0 && scheduled.get(currentPhase).every((id) => completed.has(id)), "fixture phase not drained");
      phase = undefined;
      next++;
    },
    finish() {
      check(!failed && !closing && !sealed && next === PHASES.length, "fixture run is incomplete");
      sealed = true;
      return { schemaVersion: 1, source: "synthetic-node-diagnostic-reads", requests: structuredClone(
        PHASES.flatMap((name) => scheduled.get(name).map((id) => completed.get(id)))
      ) };
    },
    close() {
      if (!closing) {
        closing = new Promise((resolve) => server.close(resolve)).then(() => Promise.all(pending)).then(() => undefined);
        for (const socket of sockets) socket.destroy();
      }
      return closing;
    },
  });
}
