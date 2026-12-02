const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");

test("serves h2c POST requests as HTTP/1.1", async () => {
  const originalCreateServer = http.createServer;
  delete require.cache[require.resolve("../../custom-server.js")];
  require("../../custom-server.js");

  const server = http.createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.upgrade, undefined);
    assert.equal(req.headers["http2-settings"], undefined);
    assert.equal(req.headers.connection, "close");
    const body = [];
    for await (const chunk of req) body.push(chunk);
    assert.equal(Buffer.concat(body).toString("utf8"), '{"model":"test","stream":true}');
    res.setHeader("Content-Type", "text/event-stream");
    res.end("data: [DONE]\n\n");
  });
  server.on("upgrade", (_req, socket) => socket.destroy());

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;

    const response = await new Promise((resolve, reject) => {
      const chunks = [];
      const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
        const body = '{"model":"test","stream":true}';
        socket.write([
          "POST /v1/chat/completions HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Connection: Upgrade, HTTP2-Settings",
          "Upgrade: h2c",
          "HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA",
          `Content-Length: ${Buffer.byteLength(body)}`,
          "Content-Type: application/json",
          "",
          "",
        ].join("\r\n"));
        setImmediate(() => socket.write(body));
      });
      socket.setTimeout(2_000, () => {
        socket.destroy();
        reject(new Error("h2c fallback response timed out"));
      });
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      socket.on("error", reject);
    });

    assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
    assert.match(response, /\r\nContent-Type: text\/event-stream\r\n/i);
    assert.match(response, /\r\nConnection: close\r\n/i);
    assert.match(response, /\r\n\r\ndata: \[DONE\]\n\n$/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    http.createServer = originalCreateServer;
  }
});

// Check the fallback in isolation: no network input or real upstream is needed.
test("h2c rejects over-cap bodies and expires an incomplete body", (t) => {
  const { EventEmitter } = require("node:events");
  const originalCreateServer = http.createServer;
  const originalTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let onTimeout;
  let delay;
  let cleared;
  global.setTimeout = (callback, ms) => {
    onTimeout = callback;
    delay = ms;
    return { unref() {} };
  };
  global.clearTimeout = () => { cleared = true; };
  t.after(() => {
    http.createServer = originalCreateServer;
    global.setTimeout = originalTimeout;
    global.clearTimeout = originalClearTimeout;
  });
  delete require.cache[require.resolve("../../custom-server.js")];
  require("../../custom-server.js");

  const server = http.createServer(() => assert.fail("invalid body reached request handler"));
  function mockSocket() {
    const socket = new EventEmitter();
    socket.resume = () => {};
    socket.destroy = () => { socket.destroyed = true; socket.emit("close"); };
    return socket;
  }
  const request = (headers) => ({ headers: { upgrade: "h2c", ...headers } });
  for (const headers of [
    { "content-length": String(128 * 1024 * 1024 + 1) },
    { "content-length": "1.25" },
    { "transfer-encoding": "chunked" },
  ]) {
    const socket = mockSocket();
    assert.equal(server.emit("upgrade", request(headers), socket, Buffer.alloc(0)), true);
    assert.equal(socket.destroyed, true);
    assert.equal(onTimeout, undefined);
  }

  const socket = mockSocket();
  server.emit("upgrade", request({ "content-length": "3" }), socket, Buffer.alloc(0));
  assert.equal(delay, 15_000);
  const deadline = onTimeout;
  socket.emit("data", Buffer.from("a"));
  assert.equal(onTimeout, deadline, "partial body must not reset the absolute deadline");
  deadline();
  assert.equal(socket.destroyed, true);
  assert.equal(cleared, true);
  assert.equal(socket.listenerCount("data"), 0);
});

test("SIGTERM stops admission, drains the response, then flushes and closes storage", async () => {
  const { spawn } = require("node:child_process");
  const { mkdtempSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join, dirname } = require("node:path");
  const { pathToFileURL } = require("node:url");
  const { DatabaseSync } = require("node:sqlite");
  const dataDir = mkdtempSync(join(tmpdir(), "9router-shutdown-"));
  const source = String.raw`
    const assert = require("node:assert/strict");
    const http = require("node:http");
    const { installSignalHandlers } = require(process.argv[1]);
    const state = globalThis[Symbol.for("9router.shutdownHooks")];
    const { registerHooks } = require("node:module");
    const src = process.argv[2];
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) specifier = new URL(specifier.slice(2), src).href;
      return nextResolve(specifier, context);
    } });
    const events = [];
    state.stop.add(() => { events.push("stop"); });
    state.flush.add(async () => { await Promise.resolve(); events.push("flush details"); });
    state.flush.add(async () => { await Promise.resolve(); events.push("flush usage"); });
    state.close.add(() => { events.push("close SQLite"); });
    installSignalHandlers({ drainMs: 1000, timeoutMs: 2000 });
    const server = http.createServer(async (req, res) => {
      const signal = () => {
        if (process.platform === "win32") process.emit("SIGTERM");
        else process.kill(process.pid, "SIGTERM");
      };
      signal();
      signal();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(server.listening, false);
      assert.deepEqual(events, ["stop"]);
      events.push("drained");
      const { saveRequestDetail } = await import(new URL("lib/db/repos/requestDetailsRepo.js", src));
      void saveRequestDetail({ id: "shutdown-final-detail", model: "fixture" });
      res.end("ok");
    });
    server.listen(0, "127.0.0.1", () => {
      http.get({ host: "127.0.0.1", port: server.address().port, agent: false }, (res) => res.resume());
    });
    process.on("exit", () => {
      assert.deepEqual(events, ["stop", "drained", "flush details", "flush usage", "close SQLite"]);
      console.log("ordered shutdown");
    });
  `;
  try {
    const wrapper = require.resolve("../../custom-server.js");
    const src = pathToFileURL(join(dirname(wrapper), "src") + "/").href;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", source, wrapper, src], {
        env: { ...process.env, DATA_DIR: dataDir, ENABLE_REQUEST_LOGS: "true" },
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /ordered shutdown/);
    const db = new DatabaseSync(join(dataDir, "db", "data.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT id FROM requestDetails").get()?.id, "shutdown-final-detail");
    } finally { db.close(); }
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});
