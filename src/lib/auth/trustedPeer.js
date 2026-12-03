import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

// x-9r-real-ip is trustworthy only when custom-server stamped it from the TCP socket
// or verified a private Go ingress request. Only the Node-generated proof is accepted.
export function hasTrustedPeerHeaders(request) {
  const token = process.env.NINEROUTER_PEER_TOKEN;
  if (!token) return false;
  const supplied = request.headers.get("x-9r-peer-token");
  // Only one ASCII token is valid; Fetch Headers coalesces duplicates with a comma.
  if (typeof supplied !== "string" || supplied.length !== token.length
    || !/^[\x21-\x2b\x2d-\x7e]+$/.test(supplied)) return false;

  const received = Buffer.from(supplied, "utf8");
  const expected = Buffer.from(token, "utf8");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function hasTrustedPipeHeaders(request) {
  return request.headers.get("x-9r-go-peer") === "1" && hasTrustedPeerHeaders(request);
}

export function isTrustedPipeCallback(request, endpoint) {
  return request.headers.get("x-9r-go-internal") === endpoint && hasTrustedPipeHeaders(request);
}
