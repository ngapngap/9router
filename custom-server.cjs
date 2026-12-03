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

function trackRequest(result) {
  if (typeof result?.then !== "function") return result;
  pendingRequests.add(result);
  const done = () => pendingRequests.delete(result);
  result.then(done, done);
  return result;
}

function installSignalHandlers({ drainMs = SHUTDOWN_DRAIN_MS, timeoutMs = SHUTDOWN_TIMEOUT_MS, supervisorFd } = {}) {
  function reportSupervisor(message) {
    try {
      return fs.writeSync(supervisorFd, message) === Buffer.byteLength(message);
    } catch {
      return false;
    }
  }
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
      if (!failed && supervisorFd !== undefined && !reportSupervisor("drained\n")) failed = true;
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
  lifecycle.supervised = supervisorFd !== undefined;
  let requested = false;
  lifecycle.shutdown = supervisorFd === undefined ? shutdown : () => {
    if (requested) return true;
    requested = reportSupervisor("shutdown\n");
    if (!requested) console.error("[Shutdown] Could not signal supervisor");
    return requested;
  };
}

// Reject the reserved IPC namespace before Next can normalize or route it.
function isInternalTarget(url) {
  let candidate = String(url || "").split(/[?#]/, 1)[0];
  // Absolute form can be parsed by intermediaries as well as origin form.
  candidate = candidate.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/\\]*/i, "");
  for (let i = 0; i < 8; i++) {
    const pathname = path.posix.normalize(`/${candidate.replace(/\\/g, "/")}`).toLowerCase();
    if (pathname === "/internal" || pathname.startsWith("/internal/")) return true;
    if (!candidate.includes("%")) return false;
    try {
      const decoded = decodeURIComponent(candidate);
      if (decoded === candidate) return false;
      candidate = decoded.split(/[?#]/, 1)[0];
    } catch {
      // A malformed escape elsewhere cannot conceal an otherwise reserved segment.
      const decoded = candidate.replace(/%([\da-f]{2})/gi, (_part, byte) => String.fromCharCode(parseInt(byte, 16)));
      if (decoded === candidate) return false;
      candidate = decoded.split(/[?#]/, 1)[0];
    }
  }
  return true;
}

const TCP_CONTROL_HEADERS = new Set(["x-9r-real-ip", "x-9r-via-proxy", "x-9r-peer-token",
  "x-9r-ipc-token", "x-9r-action", "x-9r-orig-method", "x-9r-orig-path", "x-9r-orig-query", "x-9r-body-retained"]);
function stripTcpControlHeaders(req) {
  const remove = (key) => TCP_CONTROL_HEADERS.has(key.toLowerCase()) || key.toLowerCase().startsWith("x-9r-go-");
  for (const key of Object.keys(req.headers)) if (remove(key)) delete req.headers[key];
  const distinct = req.headersDistinct;
  for (const key of Object.keys(distinct)) if (remove(key)) delete distinct[key];
  req.rawHeaders = req.rawHeaders.filter((_, i, raw) => !remove(raw[i - i % 2]));
}

function trackServer(server) {
  server.on("listening", () => servers.add(server));
  server.on("close", () => servers.delete(server));
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return server;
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
    if (isInternalTarget(req.url)) {
      res.writeHead(404, { Connection: "close" });
      return res.end();
    }
    stripTcpControlHeaders(req);
    const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
    const xff = req.headers["x-forwarded-for"];
    const xRealIp = req.headers["x-real-ip"];
    const viaProxy = !!(xff || xRealIp);
    const isLoopbackProxy = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
    // Trust forwarding headers only when the TCP peer is a local reverse proxy.
    // Direct/public sockets remain keyed by the unspoofable peer address.
    const proxyIp = xRealIp || (xff ? String(xff).split(",")[0].trim() : "");
    const ip = isLoopbackProxy && proxyIp ? proxyIp : socketIp;
    delete req.headers["x-forwarded-for"];
    delete req.headersDistinct["x-forwarded-for"];
    req.rawHeaders = req.rawHeaders.filter((_, i, raw) => raw[i - i % 2].toLowerCase() !== "x-forwarded-for");
    const stamp = (name, value) => {
      req.headers[name] = value;
      req.headersDistinct[name] = [value];
      req.rawHeaders.push(name, value);
    };
    stamp("x-9r-real-ip", ip);
    stamp("x-9r-peer-token", PEER_TOKEN);
    if (viaProxy) stamp("x-9r-via-proxy", "1");
    return trackRequest(handler(req, res));
  };
  const server = trackServer(origCreate(...rest, wrapped));
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event === "upgrade" && isInternalTarget(req.url)) {
      socket.destroy();
      return true;
    }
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

async function startPrivate(config, privatePeer) {
  const dir = __dirname;
  process.env.NODE_ENV = "production";
  // Next router debug logs raw URL/headers, including the application peer proof.
  delete process.env.DEBUG;
  process.chdir(dir);
  const nextConfig = JSON.parse(fs.readFileSync(path.join(dir, ".next", "required-server-files.json"), "utf8")).config;
  if (nextConfig?.output !== "standalone") throw new Error("Private ingress requires a standalone Next build");
  process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);
  const port = Number(process.env.PORT || "20128");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid ingress origin port");
  // Next still needs an HTTP origin for its retained proxy/router. This does
  // not create a listener (the same port belongs to the Go supervisor).
  const hostname = "localhost";
  process.env.PORT = String(port);
  process.env.__NEXT_PRIVATE_ORIGIN = `http://${hostname}:${port}`;
  Object.defineProperty(globalThis, Symbol.for("9router.compatibleModelDiscovery.privateIngress"), { value: true });
  const { getRequestHandlers } = require("next/dist/server/lib/start-server");
  const { ENDPOINTS, parseResolveHeaders } = await import("./src/lib/goPipe/ipcV1.mjs");
  const server = trackServer(origCreate({ maxHeaderSize: 64 * 1024, headersTimeout: 20_000,
    requestTimeout: 0, keepAliveTimeout: 75_000 }));
  const { requestHandler } = await getRequestHandlers({ dir, port, hostname, isDev: false, server });
  const handle = privatePeer.createPrivateHandler({ token: config.token, peerToken: PEER_TOKEN,
    endpoints: ENDPOINTS, parseResolveHeaders, isInternalTarget, app: requestHandler,
    stopping: () => lifecycle.stopping });
  const dispatch = (req, res) => trackRequest(handle(req, res));
  server.on("request", dispatch);
  // Do not let Node auto-emit 100 Continue before private authentication.
  // The supervisor strips Expect and never requires a private 100 response.
  server.on("checkContinue", dispatch);
  server.on("checkExpectation", dispatch);
  // h2c headers have already been stripped by Go. There is no private upgrade.
  server.on("upgrade", (_req, socket) => socket.destroy());
  if (!lifecycle.stopping) await privatePeer.listenPrivate(server, config.socketPath);
}

module.exports = { installSignalHandlers, isInternalTarget };

if (require.main === module) {
  // Next must not race our application-level drain and DB shutdown.
  process.env.NEXT_MANUAL_SIG_HANDLE = "1";
  const privateIngress = ["NINEROUTER_IPC_SOCKET", "NINEROUTER_IPC_TOKEN", "NINEROUTER_SUPERVISOR_FD"]
    .some((key) => process.env[key] !== undefined);
  // Publish the selected runtime mode to the in-process dashboard. This cannot
  // be inherited by a child or set by a setting/header. Invalid private startup
  // aborts below before any dashboard route can read it.
  Object.defineProperty(globalThis, Symbol.for("9router.databaseExportTransport"), { value: privateIngress });
  if (privateIngress) {
    try {
      const privatePeer = require("./src/lib/goPipe/privatePeer.cjs");
      const config = privatePeer.readPrivateConfig();
      // No application code or subprocess needs the IPC token after startup.
      delete process.env.NINEROUTER_IPC_TOKEN;
      installSignalHandlers({ supervisorFd: config.supervisorFd });
      startPrivate(config, privatePeer).catch(() => {
        console.error("[Ingress] Could not start private Node listener");
        process.exit(1);
      });
    } catch {
      console.error("[Ingress] Invalid private Node listener configuration");
      process.exit(1);
    }
  } else {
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
}
