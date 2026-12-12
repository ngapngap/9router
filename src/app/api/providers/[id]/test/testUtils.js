import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { PROVIDERS } from "open-sse/config/providers.js";
import { refreshProviderCredentials, shouldRefreshCredentials } from "open-sse/services/oauthCredentialManager.js";
import { KiroService } from "@/lib/oauth/services/kiro.js";
import { KILOCODE_CONFIG, WORKBUDDY_CONFIG, WORKBUDDY_AI_CONFIG } from "@/lib/oauth/constants/oauth.js";
import { buildKimiHeaders } from "open-sse/config/appConstants.js";

const OAUTH_PROVIDERS = new Set(["codex", "autoclaw", "glm", "workbuddy", "workbuddy-ai", "kiro", "kimi", "kimi-coding", "kilocode"]);
const OAUTH_CANONICAL = Object.freeze({ "kimi-coding": "kimi" });
const SAFE_INVALID = "Invalid API key or expired credentials";
const SAFE_NETWORK = "Could not reach provider";

function canonical(provider) { return Object.hasOwn(OAUTH_CANONICAL, provider) ? OAUTH_CANONICAL[provider] : provider; }
function safeFailure(error = SAFE_INVALID) { return { valid: false, error }; }
function responseFailure(response) {
  if (response.status === 401 || response.status === 403) return SAFE_INVALID;
  return `API returned ${response.status}`;
}
function withTimeout(options = {}) {
  return { ...options, signal: options.signal || AbortSignal.timeout(15000) };
}
// Only compatible nodes use their stored base URL; built-in providers never
// consume connection-supplied endpoints. Keep existing HTTP(S) node support.
function validateCompatBaseUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

async function fetchWithConnectionProxy(url, options = {}, effectiveProxy = null) {
  const timed = withTimeout(options);
  if (!effectiveProxy?.vercelRelayUrl && !effectiveProxy?.connectionProxyEnabled && !(effectiveProxy?.strictProxy && effectiveProxy?.proxyPoolId)) return fetch(url, timed);
  const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
  return proxyAwareFetch(url, timed, effectiveProxy);
}

async function probe(url, options, effectiveProxy) {
  try {
    const response = await fetchWithConnectionProxy(url, options, effectiveProxy);
    return { valid: response.ok, error: response.ok ? null : responseFailure(response), status: response.status };
  } catch {
    return safeFailure(SAFE_NETWORK);
  }
}

function chatBody(model = "gpt-4o-mini") {
  return JSON.stringify({ model, max_tokens: 1, stream: false, messages: [{ role: "user", content: "ping" }] });
}

function compatUrl(baseUrl) {
  const parsed = validateCompatBaseUrl(baseUrl);
  if (!parsed) return null;
  parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}/models`.replace(/^\/models\/models$/, "/models");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

async function testApiKeyConnection(connection, effectiveProxy = null) {
  const provider = connection.provider;
  if (provider === "opencode") {
    return probe("https://opencode.ai/zen/v1/models", { headers: { Authorization: "Bearer public", "User-Agent": "opencode/1.18.31" } }, effectiveProxy);
  }
  const key = connection.apiKey || connection.accessToken;
  if (typeof key !== "string" || !key.trim()) return safeFailure("No API key");
  const token = key.trim();
  if (isOpenAICompatibleProvider(provider) || provider === "openai-compatible") {
    const url = compatUrl(connection.providerSpecificData?.baseUrl);
    if (!url) return safeFailure("Missing or invalid base URL");
    return probe(url, { headers: { Authorization: `Bearer ${token}` } }, effectiveProxy);
  }
  if (isAnthropicCompatibleProvider(provider)) {
    const base = validateCompatBaseUrl(connection.providerSpecificData?.baseUrl);
    if (!base) return safeFailure("Missing or invalid base URL");
    base.pathname = base.pathname.replace(/\/$/, "").replace(/\/messages$/, "");
    base.pathname += base.pathname.endsWith("/v1") ? "/messages" : "/v1/messages";
    base.search = "";
    base.hash = "";
    return probe(base.toString(), {
      method: "POST",
      headers: { "x-api-key": token, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: connection.defaultModel || "claude-3-haiku-20240307", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
    }, effectiveProxy).then((result) => result.status === 400 || result.status === 429 ? { valid: true, error: null } : result);
  }
  if (provider === "kiro") {
    try {
      const region = connection.providerSpecificData?.region || "us-east-1";
      await new KiroService().validateApiKey(token, region, (url, options) => fetchWithConnectionProxy(url, options, effectiveProxy));
      return { valid: true, error: null };
    } catch { return safeFailure(); }
  }

  const staticValidationUrls = {
    openrouter: "https://openrouter.ai/api/v1/auth/key",
    fireworks: PROVIDERS.fireworks?.validateUrl,
    cerebras: PROVIDERS.cerebras?.validateUrl,
    nvidia: PROVIDERS.nvidia?.validateUrl,
    ollama: "https://ollama.com/api/tags",
    "glm-cn": "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions",
    glm: "https://api.z.ai/api/anthropic/v1/messages",
    kimi: "https://api.kimi.com/coding/v1/messages",
    "kimi-coding": "https://api.kimi.com/coding/v1/messages",
    "opencode-go": "https://opencode.ai/zen/go/v1/chat/completions",
  };
  const url = Object.hasOwn(staticValidationUrls, provider) ? staticValidationUrls[provider] : undefined;
  if (!url) return safeFailure("Provider test not supported");
  const anthropic = provider === "glm" || provider === "kimi" || provider === "kimi-coding";
  const method = anthropic || provider === "glm-cn" || provider === "opencode-go" ? "POST" : "GET";
  const headers = anthropic
    ? { "x-api-key": token, "anthropic-version": "2023-06-01", "content-type": "application/json" }
    : { Authorization: `Bearer ${token}` };
  if (method === "POST") headers["content-type"] = "application/json";
  const model = provider === "glm" ? "glm-4.7" : provider === "kimi" || provider === "kimi-coding" ? "kimi-latest" : provider === "glm-cn" ? "glm-4.7" : provider === "opencode-go" ? "deepseek-flash" : undefined;
  const body = method === "POST" ? (anthropic
    ? JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] })
    : chatBody(model)) : undefined;
  const result = await probe(url, { method, headers, ...(body ? { body } : {}) }, effectiveProxy);
  if (method === "POST" && result.status === 400) return { valid: true, error: null };
  return result;
}

/** OAuth test status classifier intentionally never returns provider response bodies. */
export function classifyOAuthProbeResult(response, config = {}) {
  if (!response) return { valid: false, error: SAFE_NETWORK, soft: false };
  const status = response.status;
  if (response.ok || config.acceptStatuses?.includes(status)) return { valid: true, error: null, soft: false };
  if (status === 401 || status === 403) return { valid: false, error: SAFE_INVALID, soft: false };
  return { valid: false, error: `API returned ${status}`, soft: false };
}

function decodeJwtExp(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch { return null; }
}

async function refreshOAuthToken(connection, effectiveProxy) {
  if (!connection.refreshToken || !OAUTH_PROVIDERS.has(connection.provider)) return null;
  try {
    const tokens = await refreshProviderCredentials(canonical(connection.provider), connection, undefined, effectiveProxy);
    return tokens?.accessToken ? tokens : null;
  } catch { return null; }
}

async function runOAuthProbe(connection, token, effectiveProxy) {
  const provider = canonical(connection.provider);
  if (provider === "codex") {
    const data = connection.providerSpecificData;
    const accountId = data?.workspaceId || data?.chatgptAccountId || data?.accountId;
    return probe(PROVIDERS.codex.usage.url, { headers: {
      Authorization: `Bearer ${token}`, ...(accountId ? { "ChatGPT-Account-ID": accountId } : {}),
    } }, effectiveProxy);
  }
  if (provider === "autoclaw") {
    const exp = decodeJwtExp(token);
    if (!exp) return safeFailure("Invalid access token");
    return exp > Date.now() ? { valid: true, error: null } : safeFailure("Token expired");
  }
  if (provider === "kiro") {
    // ListAvailableProfiles is a discovery endpoint and can return an empty list
    // for invalid credentials; expiry/refresh is the reliable non-invasive check.
    const exp = decodeJwtExp(token) || Date.parse(connection.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) return safeFailure("Token expired");
    return { valid: true, error: null };
  }
  if (provider === "kilocode") {
    return probe(`${KILOCODE_CONFIG.apiBaseUrl}/api/profile`, { headers: { Authorization: `Bearer ${token}` } }, effectiveProxy);
  }
  if (provider === "workbuddy" || provider === "workbuddy-ai") {
    const config = provider === "workbuddy" ? WORKBUDDY_CONFIG : WORKBUDDY_AI_CONFIG;
    const result = await probe(`${config.baseUrl}/v2/plugin/login/account`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": config.userAgent, "X-Domain": new URL(config.baseUrl).host, ...(connection.providerSpecificData?.uid ? { "X-User-Id": String(connection.providerSpecificData.uid) } : {}) },
    }, effectiveProxy);
    return result;
  }
  if (provider === "glm") {
    return probe("https://api.z.ai/api/anthropic/v1/messages", {
      method: "POST",
      headers: { "x-api-key": token, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "glm-4.7", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
    }, effectiveProxy);
  }
  if (provider === "kimi") {
    return probe("https://api.kimi.com/coding/v1/messages", {
      method: "POST",
      headers: { ...buildKimiHeaders(connection.providerSpecificData?.deviceId), Authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "kimi-latest", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
    }, effectiveProxy);
  }
  return safeFailure("Provider test not supported");
}

export async function testOAuthConnection(connection, effectiveProxy = null) {
  if (!OAUTH_PROVIDERS.has(connection.provider)) return safeFailure("Provider test not supported");
  let token = connection.accessToken;
  if (!token) return safeFailure("No access token");
  let refreshed = false;
  let newTokens = null;
  const shouldRefresh = shouldRefreshCredentials(canonical(connection.provider), connection) ||
    Boolean(decodeJwtExp(token) && decodeJwtExp(token) <= Date.now());
  if (shouldRefresh && connection.refreshToken && connection.provider !== "glm" && connection.provider !== "kilocode") {
    newTokens = await refreshOAuthToken(connection, effectiveProxy);
    if (newTokens?.accessToken) {
      token = newTokens.accessToken;
      refreshed = true;
    }
  }
  let probeConnection = newTokens ? { ...connection, ...newTokens, providerSpecificData: { ...connection.providerSpecificData, ...newTokens.providerSpecificData } } : connection;
  let result = await runOAuthProbe(probeConnection, token, effectiveProxy);
  if (!result.valid && !refreshed && result.error === SAFE_INVALID && connection.refreshToken && connection.provider !== "glm" && connection.provider !== "kilocode") {
    newTokens = await refreshOAuthToken(connection, effectiveProxy);
    if (newTokens?.accessToken) {
      refreshed = true;
      probeConnection = { ...connection, ...newTokens, providerSpecificData: { ...connection.providerSpecificData, ...newTokens.providerSpecificData } };
      result = await runOAuthProbe(probeConnection, newTokens.accessToken, effectiveProxy);
    }
  }
  return { ...result, refreshed, newTokens };
}

/** Test one stored connection, persist safe status and rotated credentials. */
export async function testSingleConnection(id) {
  const connection = await getProviderConnectionById(id);
  const testedAt = new Date().toISOString();
  if (!connection) return { valid: false, error: "Connection not found", latencyMs: 0, testedAt };
  const effectiveProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  if (connection.provider === "codex" && effectiveProxy.source === "error") return { ...safeFailure(SAFE_NETWORK), latencyMs: 0, testedAt };
  if (effectiveProxy.connectionProxyEnabled && effectiveProxy.connectionProxyUrl && !effectiveProxy.vercelRelayUrl) {
    try {
      const proxyResult = await testProxyUrl({ proxyUrl: effectiveProxy.connectionProxyUrl });
      if (!proxyResult.ok) {
        const message = "Connection proxy test failed";
        await updateProviderConnection(id, { testStatus: "error", lastError: message, lastErrorAt: testedAt });
        return { valid: false, error: message, latencyMs: 0, testedAt };
      }
    } catch {
      await updateProviderConnection(id, { testStatus: "error", lastError: "Connection proxy test failed", lastErrorAt: testedAt });
      return { valid: false, error: "Connection proxy test failed", latencyMs: 0, testedAt };
    }
  }
  const start = Date.now();
  let result;
  try {
    if (["apikey", "api_key", "cookie"].includes(connection.authType)) result = await testApiKeyConnection(connection, effectiveProxy);
    else result = await testOAuthConnection(connection, effectiveProxy);
  } catch { result = safeFailure(SAFE_NETWORK); }
  const latencyMs = Date.now() - start;
  const now = new Date().toISOString();
  const softWarning = result.valid && (result.warning || result.error);
  const update = {
    testStatus: result.valid ? "active" : "error",
    lastError: result.valid ? (softWarning || null) : result.error,
    lastErrorAt: result.valid && !softWarning ? null : now,
  };
  // Save successful rotations regardless of the follow-up probe result, so a
  // rotated refresh token is never lost after an unrelated network failure.
  if (result.refreshed && result.newTokens) {
    const next = result.newTokens;
    for (const field of ["accessToken", "refreshToken", "apiKey", "idToken", "lastRefreshAt", "expiresIn", "expiresAt"]) {
      if (next[field] !== undefined && next[field] !== null) update[field] = next[field];
    }
    if (next.expiresIn > 0) update.expiresAt = new Date(Date.now() + next.expiresIn * 1000).toISOString();
    if (next.providerSpecificData) update.providerSpecificData = { ...(connection.providerSpecificData || {}), ...next.providerSpecificData };
  }
  await updateProviderConnection(id, update);
  return { valid: result.valid, error: result.error || null, refreshed: !!result.refreshed, latencyMs, testedAt: now };
}

export { testApiKeyConnection, fetchWithConnectionProxy };
