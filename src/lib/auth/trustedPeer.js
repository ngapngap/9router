import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

// x-9r-real-ip is only trustworthy when custom-server.js stamped it from the TCP socket.
// It proves that by echoing the per-process secret it generated at boot, which a client
// cannot guess. Without the proof the header is just attacker-supplied input.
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
