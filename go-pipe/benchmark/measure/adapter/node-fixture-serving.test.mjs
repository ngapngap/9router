import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { startSyntheticNodeFixture } from "./node-fixture-serving.mjs";

const LOOPBACK = "127.0.0.1";
const PATH = "/fixture/v1/diagnostic";
const TOKEN = "benchmark-fixture-00000000000000000000000000000001";
const FRAMES = [Buffer.from("data: {\"fixture\":true}\n\n"), Buffer.from("data: [DONE]\n\n")];
const BODY = Buffer.concat(FRAMES);
const digest = (body) => createHash("sha256").update(body).digest("hex");

async function mock(t, { body, status = 200, headers = {}, split = false } = {}) {
  const received = [];
  const server = createServer((req, res) => {
    received.push({ path: req.url, method: req.method, headers: req.headers });
    res.writeHead(status, { "Content-Type": "text/event-stream", "Transfer-Encoding": "chunked", Connection: "close", ...headers });
    if (body) res.end(body);
    else if (split) {
      res.write(FRAMES[0]);
      res.end(FRAMES[1]);
    } else res.end(BODY);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, resolve);
  });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { port: server.address().port, received };
}

function options(upstreamPort, cases = {}) {
  return {
    upstreamPort, syntheticToken: TOKEN,
    cases: new Map([["case", { origin: "synthetic", route: "autoclaw-direct", bytes: BODY.length, sha256: digest(BODY), ...cases }]]),
    schedules: { warmup: new Map([["warm", "case"]]), measured: new Map([["measured", "case"]]) },
  };
}

async function fixture(t, upstreamPort) {
  const listener = await startSyntheticNodeFixture(options(upstreamPort));
  t.after(() => listener.close());
  return listener;
}

function hit(port, id, { path = PATH, headers = {}, body, method = "POST" } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: LOOPBACK, port, path, method, agent: false, headers: {
      "X-Benchmark-Request-Id": id, Authorization: `Bearer ${TOKEN}`,
      Connection: "close", "Content-Length": "0", ...headers,
    } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

// No production imports, process configuration or outside hosts are used.
test("observes actual upstream reads and seals only after both real HTTP phases", async (t) => {
  const upstream = await mock(t, { split: true });
  const stages = options(upstream.port);
  const listener = await startSyntheticNodeFixture(stages);
  t.after(() => listener.close());
  stages.schedules.warmup.clear();
  stages.cases.clear();
  assert.throws(() => listener.open("measured"), /invalid fixture open/);
  assert.throws(() => listener.finish(), /incomplete/);
  listener.open("warmup");
  assert.throws(() => listener.drain("warmup"), /not drained/);
  for (const [phase, id] of [["warmup", "warm"], ["measured", "measured"]]) {
    if (phase === "measured") listener.open(phase);
    assert.deepEqual(await hit(listener.port, id), { status: 200, body: BODY });
    listener.drain(phase);
  }
  assert.deepEqual(upstream.received.map(({ path, method, headers }) => ({ path, method, headers })), ["warm", "measured"].map((id) => ({
    path: "/fixture/v1/replay", method: "POST", headers: {
      host: `${LOOPBACK}:${upstream.port}`, "content-length": "0", connection: "close", "x-benchmark-request-id": id,
    },
  })));
  const result = listener.finish();
  assert.equal(result.source, "synthetic-node-diagnostic-reads");
  assert.deepEqual(result.requests.map(({ readSizes, ...rest }) => {
    assert(readSizes.every((n) => Number.isInteger(n) && n > 0));
    assert.equal(readSizes.reduce((a, b) => a + b, 0), BODY.length);
    return rest;
  }), ["warm", "measured"].map((id) => ({ id, phase: id === "warm" ? "warmup" : "measured", case: "case", route: "autoclaw-direct", upstreamSha256: digest(BODY) })));
  assert.throws(() => listener.finish(), /incomplete/);
  assert.equal((await hit(listener.port, "measured")).status, 409);
  assert.equal(upstream.received.length, 2);
  assert.equal(listener.close(), listener.close());
});

test("rejects non-synthetic setup, unsupported ingress, provider headers and credentials", async (t) => {
  const upstream = await mock(t);
  await assert.rejects(startSyntheticNodeFixture(options(upstream.port, { origin: "authorized-redacted" })), /invalid synthetic/);
  await assert.rejects(startSyntheticNodeFixture({ ...options(upstream.port), syntheticToken: `${TOKEN}\n` }), /invalid local/);
  const listener = await fixture(t, upstream.port);
  listener.open("warmup");
  for (const [opts, status] of [
    [{ path: "/v1/chat/completions" }, 404], [{ path: `${PATH}?x=1` }, 404],
    [{ headers: { Authorization: "Bearer invalid" } }, 401],
    [{ headers: { Host: "example.invalid" } }, 400],
    [{ headers: { Cookie: "fixture=1" } }, 400],
    [{ headers: { "X-Provider-Key": "fixture" } }, 400],
    [{ headers: { "Content-Length": "1" }, body: "a" }, 400],
  ]) assert.equal((await hit(listener.port, "warm", opts)).status, status);
  assert.equal((await hit(listener.port, "unknown")).status, 409);
  assert.equal(upstream.received.length, 0);
  assert.equal((await hit(listener.port, "warm")).status, 200);
  assert.equal((await hit(listener.port, "warm")).status, 409);
  assert.throws(() => listener.drain("warmup"), /not drained/);
});

test("a known request in the wrong phase fails closed", async (t) => {
  const upstream = await mock(t);
  const listener = await fixture(t, upstream.port);
  listener.open("warmup");
  assert.equal((await hit(listener.port, "measured")).status, 409);
  assert.equal((await hit(listener.port, "warm")).status, 409);
  assert.equal(upstream.received.length, 0);
  assert.throws(() => listener.finish(), /incomplete/);
});

test("rejects redirect responses without issuing another request", async (t) => {
  const upstream = await mock(t, { status: 302, headers: { Location: "/fixture/v1/replay" } });
  const listener = await fixture(t, upstream.port);
  listener.open("warmup");
  assert.equal((await hit(listener.port, "warm")).status, 502);
  assert.equal(upstream.received.length, 1);
  assert.throws(() => listener.drain("warmup"), /not drained/);
});

test("close cancels a request waiting for upstream and publishes nothing", { timeout: 3000 }, async (t) => {
  const server = createServer(); // deliberately never reply
  server.listen(0, LOOPBACK);
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const listener = await fixture(t, server.address().port);
  listener.open("warmup");
  const accepted = once(server, "request");
  const failure = assert.rejects(hit(listener.port, "warm"));
  const [req] = await accepted;
  const disconnected = once(req.socket, "close");
  await listener.close();
  await Promise.all([failure, disconnected]);
  assert.throws(() => listener.finish(), /incomplete/);
});

test("a byte mismatch fails the run; there is no complete observation", async (t) => {
  const wrong = Buffer.from(BODY);
  wrong[0] = 65;
  const upstream = await mock(t, { body: wrong });
  const listener = await fixture(t, upstream.port);
  listener.open("warmup");
  await assert.rejects(hit(listener.port, "warm"));
  assert.throws(() => listener.drain("warmup"), /not drained/);
  assert.throws(() => listener.finish(), /incomplete/);
});
