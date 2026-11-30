import crypto from "node:crypto";
import { createProviderConnection } from "@/models";
import { KiroService } from "./services/kiro.js";
import { assertValidAwsRegion } from "./constants/oauth.js";

const sessions = new Map();
const TTL_MS = 10 * 60 * 1000;
export function rememberSocialSession(state, provider, codeVerifier) {
  for (const [key, value] of sessions) if (value.expiresAt <= Date.now()) sessions.delete(key);
  if (sessions.size >= 256) sessions.delete(sessions.keys().next().value);
  sessions.set(state, { provider, codeVerifier, expiresAt: Date.now() + TTL_MS });
}
export function takeSocialSession(state, provider, codeVerifier) {
  const session = typeof state === "string" ? sessions.get(state) : null;
  if (!session || session.expiresAt <= Date.now() || session.provider !== provider || typeof codeVerifier !== "string") return null;
  const supplied = Buffer.from(codeVerifier);
  const expected = Buffer.from(session.codeVerifier);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  sessions.delete(state);
  return session;
}
export function safeKiroConnection(connection) {
  return { id: connection.id, provider: connection.provider, email: connection.email || null };
}
export async function importKiroToken(input) {
  const { refreshToken, clientId, clientSecret, profileArn } = input || {};
  if (typeof refreshToken !== "string" || !refreshToken.trim() || refreshToken.length > 16384) throw new Error("Invalid import");
  const region = input.region || "us-east-1";
  assertValidAwsRegion(region);
  if (Boolean(clientId) !== Boolean(clientSecret) || clientId && (typeof clientId !== "string" || typeof clientSecret !== "string")) throw new Error("Invalid import");
  if (profileArn && (typeof profileArn !== "string" || !/^arn:aws(?:-[a-z]+)?:codewhisperer:[a-z0-9-]+:\d{12}:profile\//.test(profileArn))) throw new Error("Invalid profile");
  const isDevice = Boolean(clientId && clientSecret);
  const authMethod = isDevice ? input.authMethod === "builder-id" ? "builder-id" : "idc" : "imported";
  const metadata = { region, authMethod, ...(isDevice ? { clientId, clientSecret } : {}) };
  const service = new KiroService();
  const tokens = await service.refreshToken(refreshToken.trim(), metadata);
  if (!tokens.accessToken) throw new Error("Invalid token response");
  const connection = await createProviderConnection({
    provider: "kiro", authType: "oauth", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken || refreshToken.trim(),
    expiresAt: new Date(Date.now() + (Number(tokens.expiresIn) > 0 ? Number(tokens.expiresIn) : 3600) * 1000).toISOString(),
    email: service.extractEmailFromJWT(tokens.accessToken) || null,
    providerSpecificData: { ...metadata, profileArn: profileArn || tokens.profileArn || null, provider: isDevice ? "Enterprise" : "Imported" }, testStatus: "active",
  });
  return safeKiroConnection(connection);
}
