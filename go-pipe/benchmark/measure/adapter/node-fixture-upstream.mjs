import { createHash } from "node:crypto";
import { request } from "node:http";

export const LOOPBACK = "127.0.0.1";
export const MAX_BYTES = 16 << 20;
export const MAX_READS = 32_768;
export const SHA = /^[a-f0-9]{64}$/;
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;

export function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function fullMatch(regex, value) {
  return typeof value === "string" && value.match(regex)?.[0] === value;
}

// Performs exactly one direct fixture request. There is no provider URL,
// inherited proxy, redirect, DNS name, supplied header, or fallback transport.
export function openFixtureUpstream({ port, id, expected, signal, onRead }) {
  return new Promise((resolve, reject) => {
    if (!validPort(port) || !fullMatch(REQUEST_ID, id) || !(signal instanceof AbortSignal) || signal.aborted ||
        !Number.isInteger(expected?.bytes) || expected.bytes <= 0 || expected.bytes > MAX_BYTES ||
        !fullMatch(SHA, expected.sha256) || typeof onRead !== "function") {
      reject(new Error("invalid fixture upstream request"));
      return;
    }
    const outgoing = request({
      protocol: "http:", hostname: LOOPBACK, port, family: 4, agent: false,
      method: "POST", path: "/fixture/v1/replay", signal,
      headers: { Host: `${LOOPBACK}:${port}`, "Content-Length": "0", Connection: "close", "X-Benchmark-Request-Id": id },
    });
    outgoing.on("error", reject);
    outgoing.once("upgrade", (_incoming, socket) => {
      socket.destroy();
      reject(new Error("fixture upstream upgrade rejected"));
    });
    outgoing.once("socket", (socket) => {
      socket.once("connect", () => {
        if (socket.remoteAddress !== LOOPBACK || socket.remotePort !== port) {
          outgoing.destroy(new Error("unexpected fixture peer"));
        }
      });
    });
    outgoing.once("response", (incoming) => {
      const headers = incoming.headersDistinct;
      if (incoming.httpVersion !== "1.1" || incoming.statusCode !== 200 ||
          headers["content-type"]?.length !== 1 || headers["content-type"][0] !== "text/event-stream" ||
          headers["transfer-encoding"]?.length !== 1 || headers["transfer-encoding"][0] !== "chunked" ||
          headers["content-length"] || headers["content-encoding"] || headers.trailer || headers.location) {
        incoming.destroy();
        reject(new Error("unexpected fixture upstream response"));
        return;
      }
      const digest = createHash("sha256");
      const reads = [];
      let bytes = 0, observation;
      const cursor = incoming[Symbol.asyncIterator]();
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await cursor.next();
            if (done) {
              const upstreamSha256 = digest.digest("hex");
              if (!incoming.complete || incoming.rawTrailers.length || bytes !== expected.bytes || upstreamSha256 !== expected.sha256) {
                throw new Error("incomplete or unpinned fixture upstream body");
              }
              observation = { upstreamSha256, readSizes: reads };
              controller.close();
              return;
            }
            bytes += value.length;
            if (bytes > expected.bytes || reads.length >= MAX_READS || !value.length) {
              throw new Error("fixture upstream read limit exceeded");
            }
            onRead();
            // Record bytes actually yielded by Node HTTP, not mock write sizes.
            reads.push(value.length);
            digest.update(value);
            controller.enqueue(value);
          } catch (error) {
            incoming.destroy();
            controller.error(error);
          }
        },
        cancel() { incoming.destroy(); },
      }, { highWaterMark: 0 });
      resolve({
        response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
        observation: () => observation,
        close: () => incoming.destroy(),
      });
    });
    outgoing.end();
  });
}
