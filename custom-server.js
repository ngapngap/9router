const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const cluster = require("cluster");

// ─── Multi-core scaling (Node cluster) ─────────────────────────────────────
// The master binds port 20128 and spreads connections across N workers.
// Background jobs (token refresh, points recheck) must run only in worker 0:
// their env gates are read when each scheduler starts (inside server.js), so
// they are set here, before that require executes. Respawned workers reuse the
// dead worker's index, so the worker-0 slot always runs the schedulers.
const CLUSTER_WORKERS = Number(process.env.CLUSTER_WORKERS || 1);
if (cluster.isPrimary && CLUSTER_WORKERS > 1) {
  const workerIndexes = new Map(); // cluster worker.id → WORKER_INDEX
  let nextIndex = 0;
  let shuttingDown = false;
  const forkIndexed = () => {
    const index = String(nextIndex++);
    const w = cluster.fork({ WORKER_INDEX: index });
    workerIndexes.set(w.id, index);
    return w;
  };
  for (let i = 0; i < CLUSTER_WORKERS; i++) forkIndexed();
  cluster.on("exit", (worker) => {
    const index = workerIndexes.get(worker.id);
    workerIndexes.delete(worker.id);
    if (shuttingDown) {
      if (workerIndexes.size === 0) process.exit(0);
      return;
    }
    console.error(`[cluster] worker index ${index} exited — respawning`);
    forkIndexed();
  });
  // Docker stop sends SIGTERM to the master only; Node does not forward it,
  // so without this workers would be SIGKILLed with requests in flight.
  const forwardSignal = (sig) => {
    shuttingDown = true;
    for (const w of Object.values(cluster.workers)) {
      try { w.process.kill(sig); } catch { /* worker already gone */ }
    }
  };
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  return; // primary stops here — no Next, no PEER_TOKEN
}
if (!cluster.isPrimary && CLUSTER_WORKERS > 1 && process.env.WORKER_INDEX !== "0") {
  process.env.DISABLE_BACKGROUND_TOKEN_REFRESH = "1";
  process.env.DISABLE_POINTS_RECHECK = "1";
}

const origCreate = http.createServer.bind(http);

// Per-process secret proving x-9r-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-9r-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;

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

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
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
    return handler(req, res);
  };
  const server = origCreate(...rest, wrapped);
  server.once("listening", () => {
    startBackgroundTokenRefreshFromCustomServer();
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      socket.destroy();
      return true;
    }
    const chunks = [head];
    let received = head.length;
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, received).subarray(0, contentLength));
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
      socket.on("data", function readBody(chunk) {
        chunks.push(chunk);
        received += chunk.length;
        if (received < contentLength) return;
        socket.off("data", readBody);
        serve();
      });
      socket.resume();
    }
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";
    return true;
  };
  return server;
};

if (require.main === module) {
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
