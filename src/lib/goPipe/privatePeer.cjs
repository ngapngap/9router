const fs = require("node:fs");
const path = require("node:path");
const { isIP } = require("node:net");
const { timingSafeEqual } = require("node:crypto");

const HEX_TOKEN = /^[a-f0-9]{48}$/;
const CANDIDATE_PATHS = new Set([
  "/v1/chat/completions", "/api/v1/chat/completions", "/v1/responses", "/api/v1/responses",
]);
const HOP_HEADERS = new Set([
  "connection", "proxy-connection", "proxy-authorization", "proxy-authenticate", "keep-alive", "te",
  "trailer", "transfer-encoding", "upgrade", "http2-settings", "expect",
]);
const FORWARDING_HEADERS = new Set(["forwarded", "x-real-ip"]);

function readPrivateConfig(env = process.env) {
  const { NINEROUTER_IPC_SOCKET: socketPath, NINEROUTER_IPC_TOKEN: token,
    NINEROUTER_SUPERVISOR_FD: supervisorFd } = env;
  if (socketPath === undefined && token === undefined && supervisorFd === undefined) return null;
  if (!socketPath || !path.isAbsolute(socketPath) || path.normalize(socketPath) !== socketPath
    || !HEX_TOKEN.test(token ?? "") || supervisorFd !== "3" || !process.getuid
    || !fs.fstatSync(3).isFIFO()) {
    throw new Error("Invalid private ingress configuration");
  }
  return { socketPath, token, supervisorFd: 3 };
}

function verifySocketParent(socketPath) {
  const dir = path.dirname(socketPath);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid()
    || (stat.mode & 0o7777) !== 0o700 || fs.realpathSync(dir) !== dir) {
    throw new Error("Private ingress requires a UID-owned mode-0700 directory");
  }
  // Never unlink a socket that might belong to a live supervisor.
  if (fs.existsSync(socketPath) || fs.lstatSync(socketPath, { throwIfNoEntry: false })) {
    throw new Error("Private ingress socket path already exists");
  }
}

function listenPrivate(server, socketPath) {
  verifySocketParent(socketPath);
  return new Promise((resolve, reject) => {
    let oldMask;
    const restore = () => { if (oldMask !== undefined) process.umask(oldMask); };
    const error = (cause) => { restore(); reject(cause); };
    server.once("error", error);
    try {
      // The private parent already precludes access from another UID. Set the
      // restrictive umask before bind as well, and verify before reporting ready.
      oldMask = process.umask(0o177);
      server.listen(socketPath, () => {
        restore();
        server.off("error", error);
        try {
          const stat = fs.lstatSync(socketPath);
          if (!stat.isSocket() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600) {
            throw new Error("Unexpected private ingress socket ownership or mode");
          }
          resolve();
        } catch (cause) {
          server.close();
          reject(cause);
        }
      });
    } catch (cause) {
      server.off("error", error);
      error(cause);
    }
  });
}

function readHeader(req, name) {
  const values = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) values.push(req.rawHeaders[i + 1]);
  }
  return values.length === 0 ? undefined : values.length === 1 ? values[0] : null;
}

function scrubRequest(req, peerToken, peer = {}, internal) {
  const connectionTokens = String(req.headers.connection || "").split(",").map((n) => n.trim().toLowerCase());
  const raw = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (!name.startsWith("x-9r-") && !name.startsWith("x-forwarded-") && !name.startsWith("x-middleware-")
      // Internal frames require byte-for-byte Content-Length; Next must not negotiate compression.
      && !(internal && name === "accept-encoding")
      && !FORWARDING_HEADERS.has(name) && !HOP_HEADERS.has(name)
      && (name === "host" || name === "origin" || !connectionTokens.includes(name))) {
      raw.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    }
  }
  const headers = req.headers;
  const allowed = new Set(raw.filter((_, i) => i % 2 === 0).map((name) => name.toLowerCase()));
  for (const name of Object.keys(headers)) if (!allowed.has(name)) delete headers[name];
  const stamp = (name, value) => { headers[name] = value; raw.push(name, value); };
  stamp("x-9r-peer-token", peerToken);
  stamp("x-9r-go-peer", "1");
  if (peer.ip) stamp("x-9r-real-ip", peer.ip);
  // Existing guard treats header presence (not value) as via-proxy.
  if (peer.viaProxy) stamp("x-9r-via-proxy", "1");
  if (peer.proto) stamp("x-forwarded-proto", peer.proto);
  if (internal?.target) {
    stamp("x-9r-go-resolve", "1");
    stamp("x-9r-go-body-retained", internal.target.bodyRetained ? "1" : "0");
  } else if (internal?.callback) stamp("x-9r-go-internal", internal.callback);
  req.rawHeaders = raw;
  // The validator may have materialized IncomingMessage.headersDistinct already.
  // Rebuild its view as well so Next never sees the unstamped header values.
  const distinct = Object.create(null);
  for (let i = 0; i < raw.length; i += 2) (distinct[raw[i].toLowerCase()] ??= []).push(raw[i + 1]);
  req.headersDistinct = distinct;
}

function authenticatePeer(req) {
  const ip = readHeader(req, "x-9r-real-ip");
  const via = readHeader(req, "x-9r-via-proxy");
  const proto = readHeader(req, "x-forwarded-proto");
  if (typeof ip !== "string" || ip.includes("%") || !isIP(ip)
    || (via !== "0" && via !== "1")
    || (proto !== undefined && (via !== "1" || (proto !== "http" && proto !== "https")))) return null;
  return { ip, viaProxy: via === "1", proto };
}

function restrictResponse(res, allowAction) {
  const writeHead = res.writeHead;
  const addTrailers = res.addTrailers;
  const writeEarlyHints = res.writeEarlyHints;
  const internal = (name) => {
    const lower = String(name).toLowerCase();
    return lower.startsWith("x-9r-") || lower.startsWith("x-middleware-");
  };
  const filter = (headers) => {
    if (Array.isArray(headers)) {
      return headers.filter((value, index) => !internal(headers[index - index % 2]));
    }
    if (headers && typeof headers === "object") {
      return Object.fromEntries(Object.entries(headers).filter(([name]) => !internal(name)));
    }
    return headers;
  };
  res.writeHead = function (status, reason, headers) {
    const source = typeof reason === "string" ? headers : reason;
    let action = this.getHeader("x-9r-action");
    if (Array.isArray(source)) {
      for (let i = 0; i < source.length; i += 2) {
        if (String(source[i]).toLowerCase() === "x-9r-action") action = source[i + 1];
      }
    } else if (source && typeof source === "object") {
      for (const [name, value] of Object.entries(source)) if (name.toLowerCase() === "x-9r-action") action = value;
    }
    for (const name of this.getHeaderNames()) if (internal(name)) this.removeHeader(name);
    if (allowAction) this.setHeader("x-9r-action", status === 200 && action === "pipe" ? "pipe" : "passthrough");
    return typeof reason === "string"
      ? writeHead.call(this, status, reason, filter(source))
      : writeHead.call(this, status, filter(source));
  };
  res.addTrailers = function (headers) { return addTrailers.call(this, filter(headers)); };
  res.writeEarlyHints = function (headers, callback) { return writeEarlyHints.call(this, filter(headers), callback); };
  // ServerResponse.writeContinue()/writeProcessing() emit fixed status lines without headers.
}

function createPrivateHandler({ token, peerToken, endpoints, parseResolveHeaders, isInternalTarget, app, stopping }) {
  if (!HEX_TOKEN.test(token ?? "") || !peerToken) throw new Error("Invalid private ingress proof");
  const expected = Buffer.from(token, "ascii");
  const callbacks = new Set([endpoints.attemptError, endpoints.commit, endpoints.usage]);
  return async (req, res) => {
    const reject = (status, passthroughAction = false) => {
      const headers = { "cache-control": "no-store", connection: "close" };
      if (passthroughAction) headers["x-9r-action"] = "passthrough";
      res.writeHead(status, headers);
      res.end();
    };
    const proof = readHeader(req, "x-9r-ipc-token");
    if (typeof proof !== "string" || proof.length !== expected.length
      || !HEX_TOKEN.test(proof) || !timingSafeEqual(Buffer.from(proof, "ascii"), expected)) return reject(403);
    const original = req.url;
    const allowAction = original === endpoints.resolve || original === endpoints.attemptError;
    if (stopping()) return reject(503, allowAction);
    if (original === "/internal/health") {
      if (req.method !== "GET") return reject(405);
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    const resolving = original === endpoints.resolve;
    const callback = callbacks.has(original);
    if (!resolving && !callback && isInternalTarget(original)) return reject(404);
    if ((resolving || callback) && req.method !== "POST") return reject(405);
    const peer = callback ? {} : authenticatePeer(req);
    if (!peer) return reject(403);
    restrictResponse(res, allowAction);
    let target;
    if (resolving) {
      try {
        target = parseResolveHeaders(req.headersDistinct);
        if (target.method !== "POST" || !CANDIDATE_PATHS.has(target.path)) return reject(400);
      } catch {
        return reject(400);
      }
      req.url = target.path + (target.query ? `?${target.query}` : "");
    }
    scrubRequest(req, peerToken, peer, target ? { target } : callback ? { callback: original } : undefined);
    try {
      await app(req, res);
    } catch {
      // Do not log errors from private requests: they may include raw URLs or control headers.
      if (res.headersSent) res.destroy();
      else reject(500, allowAction);
    }
  };
}

module.exports = { createPrivateHandler, listenPrivate, readPrivateConfig };
