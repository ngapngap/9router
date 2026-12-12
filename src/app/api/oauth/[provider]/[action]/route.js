import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { getProviderNames, generateAuthData, exchangeTokens, pollForToken, requestDeviceCode, validatePastedAutoClawToken } from "@/lib/oauth/providers";
import { rememberDeviceSession, acquireDeviceSession, releaseDeviceSession } from "@/lib/oauth/deviceSessions";
import { assertValidAwsRegion } from "@/lib/oauth/constants/oauth.js";

import { getCodexAdminSession, rememberCodexPkce, consumeCodexCallback, CODEX_REDIRECT_URI, readCodexJson } from "@/lib/oauth/utils/server.js";

const ALIASES = Object.freeze({ "kimi-coding": "kimi" });
const canonical = (provider) => Object.hasOwn(ALIASES, provider) ? ALIASES[provider] : provider;
const DEVICE_PROVIDERS = new Set(["glm", "kiro", "kimi", "kilocode", "workbuddy", "workbuddy-ai"]);
const INVALID = "Invalid OAuth request.";
const UNAVAILABLE = "OAuth provider is temporarily unavailable. Please restart sign-in.";
function json(data, status = 200) { return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } }); }
function error(message = INVALID, status = 400) { return json({ error: message }, status); }
function safeConnection(connection) { return { id: connection.id, provider: connection.provider, email: connection.email || null, displayName: connection.displayName || null }; }
function expiresAt(expiresIn) {
  const seconds = Number(expiresIn);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(Date.now() + seconds * 1000).toISOString() : null;
}
async function readBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch { return null; }
}
function validKiroStartUrl(value) {
  if (value == null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 256) throw new Error("invalid");
  let url;
  try { url = new URL(value); } catch { throw new Error("invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.toLowerCase().endsWith(".awsapps.com") || !/^\/start\/?$/.test(url.pathname) || url.search || url.hash) throw new Error("invalid");
  return url.toString();
}
export async function GET(request, { params }) {
  const { provider: requested, action } = await params;
  const provider = canonical(requested);
  if (!getProviderNames().includes(provider)) return error("Unknown OAuth provider.");
  if (action !== "authorize" && action !== "device-code") return error("Unknown OAuth action.");
  try {
    if (action === "authorize") {
      if (provider === "codex") {
        const owner = await getCodexAdminSession(request);
        if (!owner) return error("Administrator session required.", 401);
        const auth = await generateAuthData(provider, CODEX_REDIRECT_URI);
        if (!rememberCodexPkce(owner, auth)) return error(UNAVAILABLE, 503);
        return json({ authUrl: auth.authUrl, redirectUri: CODEX_REDIRECT_URI });
      }
      if (provider !== "autoclaw") return error("Authorization URL flow is not supported for this provider.");
      return json({ method: "paste_token", instructions: "Paste the access token from the official AutoClaw client." });
    }
    if (!DEVICE_PROVIDERS.has(provider)) return error("Device authorization is not supported for this provider.");
    const query = new URL(request.url).searchParams;
    let options = {};
    if (provider === "kiro") {
      const authMethod = query.get("auth_method") || "builder-id";
      if (!["builder-id", "idc"].includes(authMethod)) return error();
      const region = query.get("region") || "us-east-1";
      assertValidAwsRegion(region);
      const startUrl = validKiroStartUrl(query.get("start_url"));
      if (authMethod === "idc" && !startUrl) return error();
      options = { region, authMethod, ...(startUrl ? { startUrl } : {}) };
    }
    const device = await requestDeviceCode(provider, undefined, options);
    if (!device || typeof device.device_code !== "string" || !device.device_code) return error(UNAVAILABLE, 502);
    const sessionId = rememberDeviceSession(provider, device);
    // Only user-facing authorization data leaves the server. No client secret,
    // raw poll bearer, provider token, or request-supplied configuration.
    return json({ sessionId, user_code: device.user_code || "", verification_uri: device.verification_uri, verification_uri_complete: device.verification_uri_complete, expires_in: device.expires_in, interval: device.interval || 5 });
  } catch (cause) { return error(cause?.message === "Invalid region" || cause?.message === "invalid" ? INVALID : UNAVAILABLE, cause?.message === "Invalid region" || cause?.message === "invalid" ? 400 : 502); }
}
export async function POST(request, { params }) {
  const { provider: requested, action } = await params;
  const provider = canonical(requested);
  if (!getProviderNames().includes(provider)) return error("Unknown OAuth provider.");
  if (action !== "poll" && action !== "exchange") return error("Unknown OAuth action.");
  if (provider === "codex" && action === "exchange") {
    const owner = await getCodexAdminSession(request);
    if (!owner) return error("Administrator session required.", 401);
    const body = await readCodexJson(request, 16 * 1024);
    const callback = consumeCodexCallback(owner, body?.callbackUrl);
    if (!callback) return error("Invalid or expired sign-in. Please restart.");
    try {
      const tokens = await exchangeTokens(provider, callback.code, CODEX_REDIRECT_URI, callback.verifier);
      const connection = await createProviderConnection({
        provider, authType: "oauth", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
        idToken: tokens.idToken, expiresAt: expiresAt(tokens.expiresIn), lastRefreshAt: tokens.lastRefreshAt,
        email: tokens.email, providerSpecificData: tokens.providerSpecificData, testStatus: "active",
      });
      return json({ success: true, connection: safeConnection(connection) });
    } catch { return error(UNAVAILABLE, 502); }
  }
  const body = await readBody(request);
  if (!body) return error();
  if (action === "exchange") {
    if (provider !== "autoclaw") return error("Token paste is not supported for this provider.");
    if (typeof body.code !== "string" || body.code.length > 16384 || body.refreshToken != null && (typeof body.refreshToken !== "string" || body.refreshToken.length > 16384)) return error();
    let tokens;
    try { tokens = validatePastedAutoClawToken(body.code, body.refreshToken || ""); } catch { return error("Invalid or expired AutoClaw access token."); }
    try {
      const connection = await createProviderConnection({ provider: "autoclaw", authType: "oauth", accessToken: tokens.access, refreshToken: tokens.refresh || null, expiresAt: tokens.expiresAt ? new Date(tokens.expiresAt).toISOString() : null, email: tokens.email || null, displayName: tokens.accountId || null, providerSpecificData: { authMethod: "oauth", ...(tokens.uid ? { uid: tokens.uid } : {}) }, testStatus: "active" });
      return json({ success: true, connection: safeConnection(connection) });
    } catch { return error(UNAVAILABLE, 502); }
  }
  if (!DEVICE_PROVIDERS.has(provider)) return error("Device polling is not supported for this provider.");
  if (typeof body.sessionId !== "string" || body.sessionId.length > 128) return error();
  const session = acquireDeviceSession(body.sessionId, provider);
  if (!session) return error("Invalid, expired, or busy device sign-in session. Please restart sign-in.");
  let finished = false;
  try {
    const result = await pollForToken(provider, session.device.device_code, null, session.device);
    if (!result.success) {
      const pending = result.pending === true;
      finished = !pending;
      return json({ success: false, error: pending ? "authorization_pending" : "authorization_failed", errorDescription: pending ? "Authorization is still pending." : "Authorization failed. Please restart sign-in.", pending, fatal: !pending });
    }
    finished = true;
    const tokens = result.tokens;
    const connection = await createProviderConnection({ provider, authType: "oauth", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken || null, expiresAt: expiresAt(tokens.expiresIn), email: tokens.email || null, displayName: tokens.displayName || null, providerSpecificData: tokens.providerSpecificData || {}, testStatus: "active" });
    return json({ success: true, connection: safeConnection(connection) });
  } catch { return error(UNAVAILABLE, 502); }
  finally { releaseDeviceSession(body.sessionId, finished); }
}
