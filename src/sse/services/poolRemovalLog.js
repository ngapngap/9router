import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir";

/**
 * Durable audit log for pool-removal decisions (sign-in failures, Insufficient
 * points, strikes). Written as JSONL under DATA_DIR/logs/pool-removals.jsonl —
 * survives container recreation (lives on the DATA_DIR bind), so removals can
 * always be investigated later instead of guessed from ephemeral stdout.
 *
 * One line per removal:
 * {
 *   ts, connectionId, provider, name, email, reason, status, errorCode,
 *   lastError, strikes, priority, tokenJti, lastUsedAt
 * }
 */

const LOG_DIR = path.join(DATA_DIR, "logs");
const LOG_FILE = path.join(LOG_DIR, "pool-removals.jsonl");

function tokenJti(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload.jti || null;
  } catch {
    return null;
  }
}

/**
 * Append a removal record. Fire-and-forget: never throws into the request path.
 */
export function logPoolRemoval(entry) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const record = {
      ts: new Date().toISOString(),
      connectionId: entry.connectionId || null,
      provider: entry.provider || null,
      name: entry.name || null,
      email: entry.email || null,
      reason: entry.reason || null,
      status: entry.status ?? null,
      errorCode: entry.errorCode ?? null,
      lastError: (entry.lastError || "").slice(0, 300) || null,
      strikes: entry.strikes ?? null,
      priority: entry.priority ?? null,
      tokenJti: tokenJti(entry.accessToken),
      lastUsedAt: entry.lastUsedAt || null,
    };
    fs.appendFileSync(LOG_FILE, JSON.stringify(record) + "\n");
  } catch {
    // Logging must never break the removal path.
  }
}
