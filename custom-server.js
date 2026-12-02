const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const origCreate = http.createServer.bind(http);

// Per-process secret proving x-9r-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-9r-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;

const MAX_H2C_BODY_BYTES = 128 * 1024 * 1024;
const H2C_BODY_TIMEOUT_MS = 15_000;
const SHUTDOWN_DRAIN_MS = 20_000;
const SHUTDOWN_TIMEOUT_MS = 25_000;
const lifecycle = globalThis[Symbol.for("9router.shutdownHooks")] ??= {
  stopping: false, stop: new Set(), flush: new Set(), close: new Set(),
};
const servers = new Set();
const sockets = new Set();
const pendingRequests = new Set();
let shutdownPromise;

// ─── SSE write coalescing ───────────────────────────────────────────────────
// The CPU profile is dominated by one socket write per SSE chunk (~25% self time:
// writev/write/clearBuffer). Upstream deltas arrive every ~10-40ms, so holding
// writes for 3ms batches them into one writev without visibly delaying tokens
// (max added latency 3ms vs ~900ms upstream TTFT). Applied at the socket layer
// so every endpoint benefits; passthrough for non-text chunks preserves
// binary/typed-array callers, and callbacks still fire after the flush.
const WRITE_COALESCE_MS = 3;
const WRITE_COALESCE_MAX = 65536;
function attachBatchedWrites(res) {
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  let buf = [];
  let bufLen = 0;
  let timer = null;
  let pendingCbs = [];
  const drop = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    buf = []; bufLen = 0;
    const cbs = pendingCbs; pendingCbs = [];
    for (const cb of cbs) { try { cb(); } catch { /* user callback */ } }
  };
  const flush = () => {
    timer = null;
    const payload = buf.length === 1 ? buf[0] : (bufLen ? Buffer.concat(buf, bufLen) : null);
    const cbs = pendingCbs;
    buf = []; bufLen = 0; pendingCbs = [];
    if (payload !== null && !res.destroyed) {
      try { origWrite(payload); } catch { /* client gone mid-window */ }
    }
    for (const cb of cbs) { try { cb(); } catch { /* user callback */ } }
  };
  res.write = function (chunk, enc, cb) {
    if (typeof enc === "function") { cb = enc; enc = undefined; }
    if (res.destroyed) { drop(); return true; }
    if (typeof chunk !== "string" && !Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
      return origWrite(chunk, enc, cb);
    }
    if (typeof chunk === "string") { buf.push(Buffer.from(chunk, enc || "utf8")); bufLen += Buffer.byteLength(chunk); }
    else { buf.push(chunk); bufLen += chunk.length; }
    if (cb) pendingCbs.push(cb);
    if (bufLen >= WRITE_COALESCE_MAX) flush();
    else if (!timer) timer = setTimeout(flush, WRITE_COALESCE_MS);
    return true;
  };
  res.end = function (chunk, enc, cb) {
    if (typeof enc === "function") { cb = enc; enc = undefined; }
    if (typeof chunk === "string") { buf.push(Buffer.from(chunk, enc || "utf8")); bufLen += Buffer.byteLength(chunk); }
    else if (Buffer.isBuffer(chunk)) { buf.push(chunk); bufLen += chunk.length; }
    if (timer) { clearTimeout(timer); timer = null; }
    if (!res.destroyed && bufLen) {
      const payload = buf.length === 1 ? buf[0] : Buffer.concat(buf, bufLen);
      buf = []; bufLen = 0;
      try { origWrite(payload); } catch { /* client gone mid-window */ }
    } else { buf = []; bufLen = 0; }
    return origEnd(cb);
  };
  res.once("close", drop);
}

let backgroundRefreshStarted = false;

function trackRequest(result) {
  if (typeof result?.then !== "function") return result;
  pendingRequests.add(result);
  const done = () => pendingRequests.delete(result);
  result.then(done, done);
  return result;
}

function installSignalHandlers({ drainMs = SHUTDOWN_DRAIN_MS, timeoutMs = SHUTDOWN_TIMEOUT_MS } = {}) {
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    lifecycle.stopping = true;
    shutdownPromise = (async () => {
      const hardDeadline = setTimeout(() => {
        console.error("[Shutdown] Deadline exceeded");
        process.exit(1);
      }, timeoutMs);
      let failed = false;
      const runPhase = async (hooks, phase) => {
        const results = await Promise.allSettled([...hooks].map(async (hook) => hook()));
        for (const result of results) {
          if (result.status === "rejected") {
            failed = true;
            console.error(`[Shutdown] ${phase} failed:`, result.reason);
          }
        }
      };
      const stopping = runPhase(lifecycle.stop, "stop");
      let drainDeadline;
      const cutOff = new Promise((resolve) => {
        drainDeadline = setTimeout(() => {
          failed = true;
          console.error("[Shutdown] Drain deadline exceeded; closing remaining connections");
          for (const socket of sockets) socket.destroy();
          resolve();
        }, drainMs);
      });
      const drained = (async () => {
        await Promise.all([...servers].map((server) => new Promise((resolve) => server.close(resolve))));
        // HTTP/1 close does not wait for upgraded sockets, including our h2c replay.
        await Promise.all([...sockets].map((socket) => new Promise((resolve) => socket.once("close", resolve))));
        await Promise.allSettled([...pendingRequests]);
      })();
      await Promise.race([drained, cutOff]);
      clearTimeout(drainDeadline);
      await stopping;
      await runPhase(lifecycle.flush, "flush");
      await runPhase(lifecycle.close, "close");
      clearTimeout(hardDeadline);
      process.exit(failed ? 1 : 0);
    })().catch((error) => {
      console.error("[Shutdown] Unexpected failure:", error);
      process.exit(1);
    });
    return shutdownPromise;
  };
  // Keep both handlers installed: a second signal must not bypass the drain.
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  lifecycle.shutdown = shutdown;
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
    if (lifecycle.stopping) {
      res.writeHead(503, { Connection: "close" });
      res.end();
      return;
    }
    const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
    const xff = req.headers["x-forwarded-for"];
    const xRealIp = req.headers["x-real-ip"];
    const viaProxy = !!(xff || xRealIp);
    const isLoopbackProxy = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
    // Trust forwarding headers only when the TCP peer is a local reverse proxy.
    // Direct/public sockets remain keyed by the unspoofable peer address.
    const proxyIp = xRealIp || (xff ? String(xff).split(",")[0].trim() : "");
    const ip = isLoopbackProxy && proxyIp ? proxyIp : socketIp;
    delete req.headers["x-9r-real-ip"];
    delete req.headers["x-forwarded-for"];
    delete req.headers["x-9r-via-proxy"];
    delete req.headers["x-9r-peer-token"];
    req.headers["x-9r-real-ip"] = ip;
    req.headers["x-9r-peer-token"] = PEER_TOKEN;
    if (viaProxy) req.headers["x-9r-via-proxy"] = "1";
    attachBatchedWrites(res);
    return trackRequest(handler(req, res));
  };
  const server = origCreate(...rest, wrapped);
  server.on("listening", () => servers.add(server));
  server.on("close", () => servers.delete(server));
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const lengthHeader = req.headers["content-length"];
    const contentLength = lengthHeader === undefined ? 0 : Number(lengthHeader);
    if (lifecycle.stopping || req.headers["transfer-encoding"] !== undefined
      || (lengthHeader !== undefined && (typeof lengthHeader !== "string" || !/^\d+$/.test(lengthHeader)))
      || !Number.isSafeInteger(contentLength) || contentLength > MAX_H2C_BODY_BYTES) {
      socket.destroy();
      return true;
    }
    const first = head.subarray(0, contentLength);
    const chunks = first.length ? [first] : [];
    let received = first.length;
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, contentLength));
      replay.push(null);
      const res = new http.ServerResponse(replay);
      res.shouldKeepAlive = false;
      res.assignSocket(socket);
      res.once("finish", () => socket.end());
      Promise.resolve().then(() => wrapped(replay, res)).catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      });
    };
    if (received >= contentLength) serve();
    else {
      // Absolute body deadline, not an idle socket timeout that bytes can reset.
      const timer = setTimeout(() => {
        cleanup();
        socket.destroy();
      }, H2C_BODY_TIMEOUT_MS);
      timer.unref?.();
      function cleanup() {
        clearTimeout(timer);
        socket.off("data", readBody);
        socket.off("close", cleanup);
      }
      function readBody(chunk) {
        const body = chunk.subarray(0, contentLength - received);
        if (body.length) chunks.push(body);
        received += body.length;
        if (received < contentLength) return;
        cleanup();
        serve();
      }
      socket.on("data", readBody);
      socket.once("close", cleanup);
      socket.resume();
    }
    return true;
  };
  return server;
};

module.exports = { installSignalHandlers };

if (require.main === module) {
  // Next must not race our application-level drain and DB shutdown.
  process.env.NEXT_MANUAL_SIG_HANDLE = "1";
  installSignalHandlers();
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    process.argv = [process.argv[0], nextBin, "start", ...process.argv.slice(2)];
    require(nextBin);
  }
}
