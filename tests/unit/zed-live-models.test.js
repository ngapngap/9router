// Zed live catalogs are retired. Keep route unknown/unsupported/no-secret guards
// and compatible-node proxy/header contracts with mocked repositories only.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connection: vi.fn(), proxy: vi.fn(), fetch: vi.fn(), update: vi.fn(),
}));
vi.mock("next/server", () => ({ NextResponse: { json: (body, options) => Response.json(body, options) } }));
vi.mock("@/models", () => ({ getProviderConnectionById: mocks.connection }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.proxy }));
vi.mock("@/sse/services/tokenRefresh", () => ({ updateProviderCredentials: mocks.update }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));
vi.mock("open-sse/services/kiroModels.js", () => ({ resolveKiroModels: vi.fn() }));
vi.mock("open-sse/services/retainedModels.js", () => ({ hasRetainedModelFetcher: () => false, resolveRetainedModels: vi.fn() }));

const { GET } = await import("@/app/api/providers/[id]/models/route.js");
const proxyOptions = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.example.test:8080", strictProxy: true, proxyPoolId: "pool-fixture" };
const secret = "never-return-this-api-key";
const oauthSecret = "never-return-this-access-token";
const connection = (provider, providerSpecificData = {}) => ({
  id: "connection-fixture", provider, authType: "apikey", apiKey: secret,
  accessToken: oauthSecret, refreshToken: "never-return-this-refresh-token",
  providerSpecificData: { clientSecret: "never-return-this-client-secret", ...providerSpecificData },
});
const getModels = (id = "connection-fixture") => GET(new Request(`http://localhost/api/providers/${id}/models`), { params: Promise.resolve({ id }) });
const assertNoSecrets = (data) => {
  const serialized = JSON.stringify(data);
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain(oauthSecret);
  expect(serialized).not.toContain("never-return-this-refresh-token");
  expect(serialized).not.toContain("never-return-this-client-secret");
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected unmocked network request"); }));
  mocks.proxy.mockResolvedValue(proxyOptions);
  mocks.fetch.mockResolvedValue(Response.json({ data: [{ id: "model-fixture", name: "Model Fixture" }] }));
});
afterEach(() => vi.unstubAllGlobals());

describe("provider models route guards", () => {
  it("returns404 for unknown connections before proxy or network access", async () => {
    mocks.connection.mockResolvedValue(null);
    const response = await getModels("unknown-fixture");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Connection not found" });
    expect(mocks.proxy).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each(["zed", "kimchi-nope", "unknown-provider-fixture"])("rejects unsupported provider%s without leaking stored credentials", async (provider) => {
    mocks.connection.mockResolvedValue(connection(provider));
    const response = await getModels();
    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error).toMatch(/does not support models listing/);
    assertNoSecrets(data);
    expect(mocks.proxy).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each(["openai-compatible-chat-fixture", "anthropic-compatible-fixture"])("requires stored base URL for%s", async (provider) => {
    mocks.connection.mockResolvedValue(connection(provider));
    const response = await getModels();
    expect(response.status).toBe(400);
    assertNoSecrets(await response.json());
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("compatible-node model list isolation", () => {
  it("honors OpenAI node proxy configuration and returns model metadata without connection secrets", async () => {
    const provider = "openai-compatible-chat-fixture";
    const stored = connection(provider, { baseUrl: "https://catalog.example.test/v1/" });
    mocks.connection.mockResolvedValue(stored);
    const response = await getModels();
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).toEqual({ provider, connectionId: stored.id, models: [{ id: "model-fixture", name: "Model Fixture" }] });
    assertNoSecrets(data);
    expect(mocks.proxy).toHaveBeenCalledWith(stored.providerSpecificData);
    expect(mocks.fetch).toHaveBeenCalledWith("https://catalog.example.test/v1/models", expect.objectContaining({
      method: "GET", headers: expect.objectContaining({ Authorization: `Bearer ${secret}` }),
    }), proxyOptions);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("uses Anthropic-compatible auth headers and normalizes a messages URL without direct fallback", async () => {
    const provider = "anthropic-compatible-fixture";
    mocks.connection.mockResolvedValue(connection(provider, { baseUrl: "https://catalog.example.test/v1/messages" }));
    const response = await getModels();
    expect(response.status).toBe(200);
    assertNoSecrets(await response.json());
    expect(mocks.fetch).toHaveBeenCalledWith("https://catalog.example.test/v1/models", expect.objectContaining({
      headers: expect.objectContaining({ "x-api-key": secret, Authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01" }),
    }), proxyOptions);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
