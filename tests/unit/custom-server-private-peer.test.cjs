const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createPrivateHandler, listenPrivate } = require("../../src/lib/goPipe/privatePeer.cjs");

const unwrapped = http.createServer;
const { isInternalTarget } = require("../../custom-server.js");
const wrapped = http.createServer;
http.createServer = unwrapped;
const proof = "a".repeat(48);
const peerToken = "b".repeat(48);
const baseHeaders = { "x-9r-ipc-token": proof, "x-9r-real-ip": "203.0.113.9", "x-9r-via-proxy": "0" };
const resolveHeaders = {
  ...baseHeaders, "x-9r-orig-method": "POST", "x-9r-orig-path": "/v1/chat/completions",
  "x-9r-orig-query": "trace=a%2Bb&trace=c", "x-9r-body-retained": "1",
};

async function boot(t, app, stopping = () => false) {
  const { ENDPOINTS, parseResolveHeaders } = await import("../../src/lib/goPipe/ipcV1.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nr-ipc-"));
  const sock = path.join(fs.realpathSync(dir), "pipe");
  const server = unwrapped(createPrivateHandler({ token: proof, peerToken, endpoints: ENDPOINTS,
    parseResolveHeaders, isInternalTarget, app, stopping }));
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await listenPrivate(server, sock);
  assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
  return { socketPath: sock };
}

function send(remote, path, headers = {}, method = "GET", body) {
  return new Promise((resolve, reject) => {
    const request = http.request({ ...remote, path, method, agent: false, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode,
        headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.once("error", reject);
    request.setTimeout(2000, () => request.destroy(new Error("private peer test timed out")));
    request.end(body);
  });
}

const skip = process.platform === "win32";

test("private token must be exactly one valid header; health never enters the Next handler", { skip }, async (t) => {
  let stopping = false;
  const remote = await boot(t, () => assert.fail("request reached Next"), () => stopping);
  for (const input of [undefined, "b".repeat(48), proof.slice(1), [proof, proof], `${proof}, ${proof}`]) {
    const headers = input === undefined ? {} : { "x-9r-ipc-token": input };
    assert.equal((await send(remote, "/internal/health", headers)).status, 403);
  }
  assert.equal((await send(remote, "/internal/health", { "x-9r-ipc-token": proof })).status, 204);
  assert.equal((await send(remote, "/internal/peek", baseHeaders, "POST")).status, 404);
  assert.equal((await send(remote, "/internal/usage?x=1", baseHeaders, "POST")).status, 404);
  stopping = true;
  assert.equal((await send(remote, "/internal/health", { "x-9r-ipc-token": proof })).status, 503);
});

test("resolve restores raw target and one request body; only its private action can leave", { skip }, async (t) => {
  const calls = [];
  const remote = await boot(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, headers: { ...req.headers }, raw: req.rawHeaders, body: Buffer.concat(chunks).toString() });
    res.setHeader("x-9r-peer-token", peerToken);
    res.writeHead(200, { "x-9r-action": "pipe", "x-9r-extra": "private",
      "x-middleware-secret": "private", "content-type": "application/octet-stream" });
    res.end("frame");
  });
  const result = await send(remote, "/internal/resolve", { ...resolveHeaders, host: "router.example",
    origin: "https://router.example", "x-9r-peer-token": "forged", "x-9r-go-internal": "/internal/usage",
    "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1", connection: "x-remove-me, close",
    "x-remove-me": "hop" }, "POST", '{"prompt":"same bytes"}');
  assert.equal(result.status, 200);
  assert.equal(result.headers["x-9r-action"], "pipe");
  assert.equal(result.headers["x-9r-peer-token"], undefined);
  assert.equal(result.headers["x-9r-extra"], undefined);
  assert.equal(result.headers["x-middleware-secret"], undefined);
  assert.equal(result.body, "frame");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "/v1/chat/completions?trace=a%2Bb&trace=c");
  assert.equal(call.body, '{"prompt":"same bytes"}');
  assert.equal(call.headers.host, "router.example");
  assert.equal(call.headers.origin, "https://router.example");
  assert.equal(call.headers["x-9r-real-ip"], "203.0.113.9");
  assert.equal(call.headers["x-9r-peer-token"], peerToken);
  assert.equal(call.headers["x-9r-go-resolve"], "1");
  assert.equal(call.headers["x-9r-go-body-retained"], "1");
  for (const header of ["x-9r-ipc-token", "x-9r-orig-query", "x-9r-via-proxy", "x-9r-go-internal",
    "x-forwarded-for", "x-real-ip", "connection", "x-remove-me"]) {
    assert.equal(call.headers[header], undefined);
    assert.equal(call.raw.map((v) => v.toLowerCase()).includes(header), false);
  }
  assert.equal((await send(remote, "/internal/resolve", { ...resolveHeaders,
    "x-9r-orig-path": ["/v1/chat/completions", "/v1/chat/completions"] }, "POST")).status, 400);
  assert.equal((await send(remote, "/internal/resolve", { ...resolveHeaders,
    "x-9r-orig-path": "/internal/usage" }, "POST")).status, 400);
  assert.equal(calls.length, 1);
});

test("proxy hints fail closed; relays cannot restamp internal routing; guard errors stay inline", { skip }, async (t) => {
  const seen = [];
  const remote = await boot(t, (req, res) => {
    seen.push({ url: req.url, headers: { ...req.headers } });
    res.setHeader("x-9r-action", "pipe");
    res.writeHead(401);
    res.end("retained guard");
  });
  assert.equal((await send(remote, "/responses", { ...baseHeaders, "x-forwarded-proto": "https" })).status, 403);
  assert.equal((await send(remote, "/responses", { ...baseHeaders, "x-9r-real-ip": ["127.0.0.1", "127.0.0.1"] })).status, 403);
  const alias = await send(remote, "/responses", { ...baseHeaders, "x-9r-real-ip": "127.0.0.1", "x-9r-via-proxy": "1",
    "x-forwarded-proto": "https", "x-9r-go-resolve": "1", "x-9r-go-internal": "/internal/usage" });
  assert.equal(alias.status, 401);
  assert.equal(alias.headers["x-9r-action"], undefined);
  assert.equal(seen[0].url, "/responses");
  assert.equal(seen[0].headers["x-9r-via-proxy"], "1");
  assert.equal(seen[0].headers["x-forwarded-proto"], "https");
  assert.equal(seen[0].headers["x-9r-go-resolve"], undefined);
  assert.equal(seen[0].headers["x-9r-go-internal"], undefined);
  const denied = await send(remote, "/internal/resolve", resolveHeaders, "POST");
  assert.equal(denied.headers["x-9r-action"], "passthrough");
  assert.equal(denied.body, "retained guard");
  await send(remote, "/internal/usage", { "x-9r-ipc-token": proof }, "POST");
  assert.equal(seen[2].headers["x-9r-go-internal"], "/internal/usage");
  assert.equal(seen[2].headers["x-9r-peer-token"], peerToken);
  assert.equal(seen[2].headers["x-9r-real-ip"], undefined);
  assert.equal(seen.length, 3);
});

test("TCP cannot reach private handlers or preserve client-supplied canary proof", async (t) => {
  let calls = 0;
  const server = wrapped((req, res) => {
    calls++;
    assert.equal(req.headers["x-9r-ipc-token"], undefined);
    assert.equal(req.headers["x-9r-go-peer"], undefined);
    assert.equal(req.headers["x-9r-go-internal"], undefined);
    assert.equal(req.headers["x-9r-legacy-hint"], "keep");
    assert.equal(req.headersDistinct["x-9r-go-internal"], undefined);
    assert.deepEqual(req.headersDistinct["x-9r-peer-token"], [process.env.NINEROUTER_PEER_TOKEN]);
    assert.equal(req.rawHeaders.map((v) => v.toLowerCase()).includes("x-9r-ipc-token"), false);
    res.end("ok");
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const remote = { host: "127.0.0.1", port: server.address().port };
  const headers = { ...baseHeaders, "x-9r-go-peer": "1", "x-9r-go-internal": "/internal/usage",
    "x-9r-legacy-hint": "keep" };
  for (const pathname of ["/internal/usage", "/%69nternal/usage", "/app/../internal/resolve",
    "/%2569nternal/commit", "//internal/usage", "/internal%2Fattempt-error"]) {
    assert.equal((await send(remote, pathname, headers, "POST")).status, 404, pathname);
  }
  assert.equal((await send(remote, "/api/health", headers)).status, 200);
  assert.equal(calls, 1);
});

test("stopping and unhandled errors preserve passthrough action on resolve/attempt-error but not health", async () => {
  const { ENDPOINTS, parseResolveHeaders } = await import("../../src/lib/goPipe/ipcV1.mjs");
  let stopping = true;
  let shouldThrow = false;
  const handle = createPrivateHandler({
    token: proof,
    peerToken,
    endpoints: ENDPOINTS,
    parseResolveHeaders,
    isInternalTarget,
    stopping: () => stopping,
    app: async () => {
      if (shouldThrow) throw new Error("boom");
    },
  });

  const invoke = async (url, method = "POST") => {
    const out = { status: null, headers: {}, ended: false };
    const rawHeaders = [
      "x-9r-ipc-token", proof,
      "x-9r-real-ip", "203.0.113.9",
      "x-9r-via-proxy", "0",
      "x-9r-orig-method", "POST",
      "x-9r-orig-path", "/v1/chat/completions",
      "x-9r-orig-query", "",
      "x-9r-body-retained", "1",
    ];
    const headers = {};
    const headersDistinct = {};
    for (let i = 0; i < rawHeaders.length; i += 2) {
      headers[rawHeaders[i]] = rawHeaders[i + 1];
      headersDistinct[rawHeaders[i]] = [rawHeaders[i + 1]];
    }
    const req = {
      url,
      method,
      headers,
      headersDistinct,
      rawHeaders,
    };
    const resHeaders = {};
    const res = {
      headersSent: false,
      writeHead(status, reason, headers) {
        const extra = typeof reason === "string" ? headers : reason;
        this.headersSent = true;
        out.status = status;
        if (extra && typeof extra === "object") {
          for (const [k, v] of Object.entries(extra)) resHeaders[k.toLowerCase()] = v;
        }
        out.headers = { ...resHeaders };
      },
      setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
      getHeader(k) { return resHeaders[k.toLowerCase()]; },
      getHeaderNames() { return Object.keys(resHeaders); },
      removeHeader(k) { delete resHeaders[k.toLowerCase()]; },
      end() { out.ended = true; },
      destroy() {},
    };
    await handle(req, res);
    return out;
  };

  const resolveStop = await invoke(ENDPOINTS.resolve, "POST");
  assert.equal(resolveStop.status, 503);
  assert.equal(resolveStop.headers["x-9r-action"], "passthrough");

  const attemptStop = await invoke(ENDPOINTS.attemptError, "POST");
  assert.equal(attemptStop.status, 503);
  assert.equal(attemptStop.headers["x-9r-action"], "passthrough");

  const healthStop = await invoke("/internal/health", "GET");
  assert.equal(healthStop.status, 503);
  assert.equal(healthStop.headers["x-9r-action"], undefined);

  stopping = false;
  shouldThrow = true;
  const resolveThrow = await invoke(ENDPOINTS.resolve, "POST");
  assert.equal(resolveThrow.status, 500);
  assert.equal(resolveThrow.headers["x-9r-action"], "passthrough");
});
