import { createHash } from "node:crypto";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { CODEX_CONFIG } from "../constants/oauth.js";

const TTL_MS = 10 * 60_000;
const MAX_PENDING = 256;
const pending = new Map();
export const CODEX_REDIRECT_URI = `http://localhost:${CODEX_CONFIG.fixedPort}${CODEX_CONFIG.callbackPath}`;

// The dashboard session is the single-instance administrator principal.
export async function getCodexAdminSession(request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== (request.nextUrl || new URL(request.url)).origin) return null;
  const token = request.cookies?.get("auth_token")?.value ||
    /^auth_token=([^;]+)$/.exec(request.headers.get("cookie")?.split(/;\s*/).find(v => v.startsWith("auth_token=")) || "")?.[1];
  if (!token) return null;
  const session = await getDashboardAuthSession(token);
  if (session?.authenticated !== true || (session.role && session.role !== "admin")) return null;
  return createHash("sha256").update(token).digest("base64url");
}

export function rememberCodexPkce(owner, auth, now = Date.now()) {
  for (const [state, item] of pending) if (item.expiresAt <= now) pending.delete(state);
  if (pending.size >= MAX_PENDING) return false;
  pending.set(auth.state, { owner, verifier: auth.codeVerifier, expiresAt: now + TTL_MS });
  return true;
}

export function consumeCodexCallback(owner, callbackUrl, now = Date.now()) {
  if (typeof callbackUrl !== "string" || callbackUrl.length > 8192) return null;
  let url;
  try { url = new URL(callbackUrl); } catch { return null; }
  if (`${url.origin}${url.pathname}` !== CODEX_REDIRECT_URI || url.username || url.password || url.hash) return null;
  const states = url.searchParams.getAll("state");
  const codes = url.searchParams.getAll("code");
  if (states.length !== 1 || codes.length !== 1 || !codes[0] || codes[0].length > 4096 || url.searchParams.has("error")) return null;
  const record = pending.get(states[0]);
  if (!record || record.owner !== owner) return null;
  pending.delete(states[0]);
  return record.expiresAt > now ? { code: codes[0], verifier: record.verifier } : null;
}

export function codexJson(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function readCodexJson(request, maxBytes = 512 * 1024) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  try {
    let length = 0;
    const chunks = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return null; }
  finally { reader.releaseLock(); }
}
