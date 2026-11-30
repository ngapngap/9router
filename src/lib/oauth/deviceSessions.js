import crypto from "node:crypto";

// Keep upstream device credentials and poll tokens on the server, not in UI JSON.
const sessions = new Map();
const MAX_SESSIONS = 256;
function sweep() {
  for (const [id, session] of sessions) if (session.expiresAt <= Date.now()) sessions.delete(id);
}
export function rememberDeviceSession(provider, device) {
  sweep();
  if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  const id = crypto.randomBytes(32).toString("base64url");
  const seconds = Number(device.expires_in);
  const ttl = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 1800) : 600;
  sessions.set(id, { provider, device, expiresAt: Date.now() + ttl * 1000, polling: false });
  return id;
}
export function acquireDeviceSession(id, provider) {
  sweep();
  const session = typeof id === "string" ? sessions.get(id) : null;
  if (!session || session.provider !== provider || session.polling) return null;
  session.polling = true;
  return session;
}
export function releaseDeviceSession(id, finished = false) {
  if (finished) sessions.delete(id);
  else {
    const session = sessions.get(id);
    if (session) session.polling = false;
  }
}
