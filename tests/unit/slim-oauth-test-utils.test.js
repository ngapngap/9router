import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), resolve: vi.fn(), proxyTest: vi.fn(), proxyFetch: vi.fn(), refresh: vi.fn(), shouldRefresh: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: mocks.get, updateProviderConnection: mocks.update }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.resolve }));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: mocks.proxyTest }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyFetch }));
vi.mock("open-sse/services/oauthCredentialManager.js", () => ({ refreshProviderCredentials: mocks.refresh, shouldRefreshCredentials: mocks.shouldRefresh }));
import { testSingleConnection, testApiKeyConnection, testOAuthConnection } from "../../src/app/api/providers/[id]/test/testUtils.js";
const jwt = (seconds = 3600) => `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString("base64url")}.signature`;
const ok = () => ({ ok: true, status: 200, json: async () => ({ models: [{ modelId: "model" }] }) });
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockResolvedValue(ok()); mocks.proxyFetch.mockResolvedValue(ok());
  mocks.resolve.mockResolvedValue({ connectionProxyEnabled: false }); mocks.proxyTest.mockResolvedValue({ ok: true });
  mocks.shouldRefresh.mockReturnValue(false); mocks.refresh.mockResolvedValue(null); mocks.update.mockResolvedValue({});
});
afterEach(() => vi.unstubAllGlobals());

describe("retained credential probes", () => {
  it.each(["openrouter", "fireworks", "cerebras", "nvidia", "ollama", "glm", "glm-cn", "kimi", "opencode-go"])("validates %s API keys against only builtin endpoints", async (provider) => {
    const result = await testApiKeyConnection({ provider, apiKey: "private-key", providerSpecificData: { baseUrl: "https://evil.test", tokenUrl: "https://evil.test" } });
    expect(result.valid).toBe(true); expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(String(mocks.fetch.mock.calls[0][0])).not.toContain("evil.test");
    expect(JSON.stringify(result)).not.toContain("private-key");
  });
  it("keeps no-auth OpenCode and generic HTTP(S) compatible nodes", async () => {
    expect((await testApiKeyConnection({ provider: "opencode" })).valid).toBe(true);
    expect(mocks.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer public");
    mocks.fetch.mockClear();
    expect((await testApiKeyConnection({ provider: "openai-compatible-local", apiKey: "key", providerSpecificData: { baseUrl: "http://127.0.0.1:1234/v1" } })).valid).toBe(true);
    expect(mocks.fetch.mock.calls[0][0]).toBe("http://127.0.0.1:1234/v1/models");
    mocks.fetch.mockClear();
    expect((await testApiKeyConnection({ provider: "openai-compatible", apiKey: "key", providerSpecificData: { baseUrl: "https://compat.test/v1" } })).valid).toBe(true);
    expect(mocks.fetch.mock.calls[0][0]).toBe("https://compat.test/v1/models");
    expect((await testApiKeyConnection({ provider: "openai-compatible", apiKey: "key", providerSpecificData: { baseUrl: "https://user:pass@compat.test" } })).valid).toBe(false);
  });
  it.each(["autoclaw", "glm", "workbuddy", "workbuddy-ai", "kiro", "kimi", "kilocode"])("preserves %s OAuth validation without credential echo", async (provider) => {
    const result = await testOAuthConnection({ provider, accessToken: provider === "autoclaw" ? jwt() : "private-access", expiresAt: new Date(Date.now() + 60000).toISOString(), providerSpecificData: { uid: "u1", deviceId: "device-1" } });
    expect(result.valid).toBe(true); expect(JSON.stringify(result)).not.toContain("private-access");
    if (provider === "kimi") expect(mocks.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer private-access");
    if (provider.startsWith("workbuddy")) expect(mocks.fetch.mock.calls[0][0]).toMatch(/\/v2\/plugin\/login\/account$/);
  });
  it("does not treat an expired opaque Kiro token as valid after failed refresh", async () => {
    mocks.shouldRefresh.mockReturnValue(true);
    const result = await testOAuthConnection({ provider: "kiro", accessToken: "opaque", refreshToken: "refresh", expiresAt: new Date(Date.now() - 60000).toISOString() });
    expect(result.valid).toBe(false); expect(result.error).toBe("Token expired");
  });
  it("uses strict connection proxy for Kiro API-key probe and recognizes api_key", async () => {
    const proxy = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test:3128", strictProxy: true, proxyPoolId: "pool-1", connectionNoProxy: "localhost" };
    mocks.resolve.mockResolvedValue(proxy);
    mocks.get.mockResolvedValue({ id: "k", provider: "kiro", authType: "api_key", apiKey: "private-api-key", providerSpecificData: { region: "us-east-1" } });
    const result = await testSingleConnection("k");
    expect(result.valid).toBe(true); expect(mocks.proxyTest).toHaveBeenCalledWith({ proxyUrl: "http://proxy.test:3128" });
    expect(mocks.proxyFetch).toHaveBeenCalledWith("https://q.us-east-1.amazonaws.com/ListAvailableModels?origin=AI_EDITOR", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer private-api-key", TokenType: "API_KEY" }) }), proxy);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("fails closed for unresolved strict pool instead of going direct", async () => {
    mocks.proxyFetch.mockRejectedValue(new Error("private-proxy-password"));
    mocks.resolve.mockResolvedValue({ strictProxy: true, proxyPoolId: "missing-pool", connectionProxyEnabled: false });
    mocks.get.mockResolvedValue({ id: "n", provider: "openrouter", authType: "apikey", apiKey: "key" });
    expect(await testSingleConnection("n")).toMatchObject({ valid: false, error: "Could not reach provider" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.update.mock.calls)).not.toContain("private-proxy-password");
  });
  it("persists rotated tokens and merged metadata even when follow-up probe fails", async () => {
    const proxy = { vercelRelayUrl: "https://relay.test", strictProxy: true, proxyPoolId: "relay" };
    const connection = { id: "w", provider: "workbuddy", authType: "oauth", accessToken: "old-access", refreshToken: "old-refresh", providerSpecificData: { uid: "old-uid", proxyPoolId: "relay", keep: true } };
    mocks.get.mockResolvedValue(connection); mocks.resolve.mockResolvedValue(proxy); mocks.shouldRefresh.mockReturnValue(true);
    mocks.refresh.mockResolvedValue({ accessToken: "rotated-access", refreshToken: "rotated-refresh", expiresIn: 3600, lastRefreshAt: "2026-01-01T00:00:00.000Z", providerSpecificData: { uid: "new-uid" } });
    mocks.proxyFetch.mockRejectedValue(new Error("secret upstream response"));
    const result = await testSingleConnection("w");
    expect(result).toMatchObject({ valid: false, refreshed: true, error: "Could not reach provider" });
    expect(mocks.refresh).toHaveBeenCalledWith("workbuddy", connection, undefined, proxy);
    expect(mocks.update).toHaveBeenCalledWith("w", expect.objectContaining({ accessToken: "rotated-access", refreshToken: "rotated-refresh", expiresIn: 3600, expiresAt: expect.any(String), lastRefreshAt: "2026-01-01T00:00:00.000Z", providerSpecificData: { uid: "new-uid", proxyPoolId: "relay", keep: true }, testStatus: "error" }));
    expect(JSON.stringify(result)).not.toMatch(/rotated-|old-access|secret upstream/);
    expect(mocks.proxyTest).not.toHaveBeenCalled();
  });
  it("refreshes once after a 401 and probes with rotated metadata", async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 401 }).mockResolvedValueOnce(ok());
    mocks.refresh.mockResolvedValue({ accessToken: "new", refreshToken: "new-refresh", providerSpecificData: { uid: "new-uid" } });
    const result = await testOAuthConnection({ provider: "workbuddy-ai", accessToken: "old", refreshToken: "old-refresh", providerSpecificData: { uid: "old-uid" } });
    expect(result).toMatchObject({ valid: true, refreshed: true }); expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[1][1].headers["X-User-Id"]).toBe("new-uid");
  });
  it("returns safe errors for upstream failures, unsupported providers, and failed proxy", async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 401, text: async () => "secret-token" });
    expect(await testApiKeyConnection({ provider: "openrouter", apiKey: "key" })).toMatchObject({ valid: false, error: "Invalid API key or expired credentials" });
    expect(await testOAuthConnection({ provider: "constructor", accessToken: "key" })).toMatchObject({ valid: false, error: "Provider test not supported" });
    mocks.get.mockResolvedValue({ id: "x", provider: "openrouter", apiKey: "key", authType: "apikey" }); mocks.resolve.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy" }); mocks.proxyTest.mockResolvedValue({ ok: false, error: "secret-proxy" });
    expect(await testSingleConnection("x")).toMatchObject({ valid: false, error: "Connection proxy test failed" });
    expect(JSON.stringify(mocks.update.mock.calls)).not.toMatch(/secret-token|secret-proxy/);
  });
});

it("tests a Codex account without leaking bearer or changing its configured egress", async () => {
  const proxy = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test:3128", strictProxy: true };
  const result = await testOAuthConnection({ provider: "codex", accessToken: "private", providerSpecificData: { chatgptAccountId: "account" } }, proxy);
  expect(result.valid).toBe(true);
  expect(mocks.proxyFetch).toHaveBeenCalledWith("https://chatgpt.com/backend-api/wham/usage", expect.objectContaining({ headers: { Authorization: "Bearer private", "ChatGPT-Account-ID": "account" } }), proxy);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain("private");
});
