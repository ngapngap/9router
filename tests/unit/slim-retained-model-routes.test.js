import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getConnection: vi.fn(), getConnections: vi.fn(), getCombos: vi.fn(), getCustomModels: vi.fn(), getModelAliases: vi.fn(),
  getDisabledModels: vi.fn(), resolveProxy: vi.fn(), updateCredentials: vi.fn(), resolveKiro: vi.fn(),
  proxyFetch: vi.fn(), keyContext: vi.fn(), filterKeys: vi.fn(),
}));
vi.mock("@/models", () => ({ getProviderConnectionById: mocks.getConnection }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getConnections, getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels, getModelAliases: mocks.getModelAliases,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: mocks.getDisabledModels }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.resolveProxy }));
vi.mock("@/sse/services/tokenRefresh", () => ({ updateProviderCredentials: mocks.updateCredentials }));
vi.mock("open-sse/services/kiroModels.js", () => ({ resolveKiroModels: mocks.resolveKiro }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyFetch }));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: mocks.keyContext, filterModelsListForKey: mocks.filterKeys }));

import { GET as getProviderModels } from "../../src/app/api/providers/[id]/models/route.js";
import { buildModelsList, GET as getV1Models } from "../../src/app/api/v1/models/route.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";

const proxy = { proxyPoolId: "pool-1", strictProxy: true, connectionProxyEnabled: false, vercelRelayUrl: "https://relay.invalid" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const request = () => new Request("http://localhost/api/models");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getConnections.mockResolvedValue([]);
  mocks.getCombos.mockResolvedValue([]);
  mocks.getCustomModels.mockResolvedValue([]);
  mocks.getModelAliases.mockResolvedValue({});
  mocks.getDisabledModels.mockResolvedValue({});
  mocks.resolveProxy.mockResolvedValue(proxy);
  mocks.filterKeys.mockImplementation(async (_context, models) => models);
});

const privateDiscoveryKey = Symbol.for("9router.compatibleModelDiscovery.privateIngress");
afterEach(() => {
  delete globalThis[privateDiscoveryKey];
  vi.unstubAllEnvs();
});

async function fetchProvider(connection) {
  mocks.getConnection.mockResolvedValue(connection);
  const response = await getProviderModels(request(), { params: Promise.resolve({ id: connection?.id || "missing" }) });
  return { response, body: await response.json() };
}

describe("retained provider model route", () => {
  it("keeps static catalogs and missing-connection response without upstream calls", async () => {
    expect((await fetchProvider(null)).response.status).toBe(404);
    const { body } = await fetchProvider({ id: "glm", provider: "glm" });
    expect(body.models.length).toBeGreaterThan(0);
    expect(mocks.proxyFetch).not.toHaveBeenCalled();
    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });

  it("preserves compatible catalog URL/auth/body and forwards PSD-resolved strict relay policy", async () => {
    const psd = { baseUrl: "https://compatible.invalid/v1/", proxyPoolId: "pool-1" };
    mocks.proxyFetch.mockResolvedValueOnce(json({ data: [{ id: "custom", custom: true }] }));
    const { body } = await fetchProvider({ id: "compatible", provider: "openai-compatible-chat-test", apiKey: "key", providerSpecificData: psd });
    expect(body.models).toEqual([{ id: "custom", custom: true }]);
    expect(mocks.resolveProxy).toHaveBeenCalledWith(psd);
    expect(mocks.proxyFetch).toHaveBeenCalledWith("https://compatible.invalid/v1/models", expect.objectContaining({
      headers: { "Content-Type": "application/json", Authorization: "Bearer key" },
    }), proxy);
  });

  it("preserves Anthropic-compatible models endpoint and authentication", async () => {
    mocks.proxyFetch.mockResolvedValueOnce(json({ models: [{ id: "claude-custom" }] }));
    const { body } = await fetchProvider({ id: "anthropic", provider: "anthropic-compatible-test", apiKey: "key", providerSpecificData: { baseUrl: "https://compatible.invalid/v1/messages" } });
    expect(body.models[0].id).toBe("claude-custom");
    expect(mocks.proxyFetch).toHaveBeenCalledWith("https://compatible.invalid/v1/models", expect.objectContaining({
      headers: expect.objectContaining({ "x-api-key": "key", "anthropic-version": "2023-06-01", Authorization: "Bearer key" }),
    }), proxy);
  });

  it("restores Kiro account models and persists refreshed credentials", async () => {
    mocks.resolveKiro.mockImplementationOnce(async (_credentials, options) => {
      expect(options.proxyOptions).toBe(proxy);
      await options.onCredentialsRefreshed({ accessToken: "fresh", refreshToken: "new", expiresIn: 3600 });
      return { models: [{ id: "live-thinking", name: "Live", contextLength: 100000 }] };
    });
    const psd = { proxyPoolId: "pool-1", authMethod: "api_key" };
    const { body } = await fetchProvider({ id: "kiro-1", provider: "kiro", apiKey: "key", refreshToken: "old", providerSpecificData: psd });
    expect(body.models[0].id).toBe("live-thinking");
    expect(mocks.resolveKiro.mock.calls[0][0]).toMatchObject({ apiKey: "key", providerSpecificData: psd });
    expect(mocks.resolveProxy).toHaveBeenCalledWith(psd);
    expect(mocks.updateCredentials).toHaveBeenCalledWith("kiro-1", expect.objectContaining({ accessToken: "fresh", refreshToken: "new", expiresIn: 3600, existingProviderSpecificData: psd }));
  });

  it("falls back to static Kiro variants when live discovery fails", async () => {
    mocks.resolveKiro.mockResolvedValueOnce(null);
    const { body } = await fetchProvider({ id: "kiro-1", provider: "kiro", accessToken: "token" });
    expect(body.models.some((m) => m.id.endsWith("-thinking"))).toBe(true);
    expect(body.warning).toMatch(/static catalog/);
  });

  it("restores retained endpoint listing without directly retrying strict proxy failure", async () => {
    mocks.proxyFetch.mockRejectedValueOnce(new Error("strict proxy unavailable"));
    const { response } = await fetchProvider({ id: "or-1", provider: "openrouter", apiKey: "key" });
    expect(response.status).toBe(502);
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);
  });
});

describe("v1 retained models", () => {
  const psd = { proxyPoolId: "pool-1" };
  beforeEach(() => {
    mocks.getConnections.mockResolvedValue([{ id: "kiro-1", provider: "kiro", accessToken: "token", refreshToken: "refresh", providerSpecificData: psd }]);
  });

  it("publishes Kiro variants, honors disabled entries, and persists refreshed credentials", async () => {
    mocks.getDisabledModels.mockResolvedValueOnce({ kr: ["blocked-thinking"] });
    mocks.resolveKiro.mockImplementationOnce(async (_credentials, options) => {
      expect(options.proxyOptions).toBe(proxy);
      await options.onCredentialsRefreshed({ accessToken: "fresh", expiresIn: 60 });
      return { models: [{ id: "live-thinking" }, { id: "blocked-thinking" }] };
    });
    const models = await buildModelsList(["llm"]);
    expect(models.some((m) => m.id === "kr/live-thinking")).toBe(true);
    expect(models.some((m) => m.id === "kr/blocked-thinking")).toBe(false);
    expect(mocks.resolveProxy).toHaveBeenCalledWith(psd);
    expect(mocks.updateCredentials).toHaveBeenCalledWith("kiro-1", expect.objectContaining({ accessToken: "fresh", refreshToken: "refresh", existingProviderSpecificData: psd }));
  });

  it("skips live discovery for recursive requests and explicit enabled-model catalogs", async () => {
    await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(mocks.resolveKiro).not.toHaveBeenCalled();
    mocks.getConnections.mockResolvedValueOnce([{ id: "kiro-1", provider: "kiro", accessToken: "token", providerSpecificData: { ...psd, enabledModels: ["chosen"] } }]);
    const models = await buildModelsList(["llm"]);
    expect(models.some((m) => m.id === "kr/chosen")).toBe(true);
    expect(mocks.resolveKiro).not.toHaveBeenCalled();
  });

  it("preserves standard Node compatible fetch even when its target matches the configured base", async () => {
    vi.stubEnv("BASE_URL", "https://legacy.invalid");
    mocks.getConnections.mockResolvedValue([{
      id: "legacy", provider: "openai-compatible-legacy", apiKey: "legacy-key",
      providerSpecificData: { baseUrl: "https://legacy.invalid/v1", prefix: "legacy" },
    }]);
    mocks.proxyFetch.mockResolvedValueOnce(json({ data: [{ id: "discovered" }] }));
    const response = await getV1Models(new Request("http://localhost/v1/models"));
    expect((await response.json()).data.map((model) => model.id)).toContain("legacy/discovered");
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps API-key model filtering and the standard Node legacy discovery hint", async () => {
    // An inherited Next origin alone does not select the canary policy.
    vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://localhost:20128");
    mocks.keyContext.mockResolvedValueOnce({ key: "scoped-key" });
    mocks.filterKeys.mockResolvedValueOnce([{ id: "permitted" }]);
    const response = await getV1Models(new Request("http://localhost/v1/models", { headers: { "x-9r-internal-models-fetch": "1" } }));
    expect(await response.json()).toEqual({ object: "list", data: [{ id: "permitted" }] });
    expect(mocks.keyContext).toHaveBeenCalled();
    expect(mocks.filterKeys.mock.calls[0][0]).toEqual({ key: "scoped-key" });
    expect(mocks.resolveKiro).not.toHaveBeenCalled();
  });
});

describe("v1 compatible discovery on private ingress", () => {
  const compatible = (provider, baseUrl) => ({
    id: provider,
    provider,
    apiKey: "provider-key",
    providerSpecificData: { baseUrl, prefix: "custom", proxyPoolId: "pool-1" },
  });
  beforeEach(() => {
    globalThis[privateDiscoveryKey] = true;
    vi.stubEnv("BASE_URL", "https://public-gateway.invalid");
    vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://localhost:20128");
    vi.stubEnv("HOSTNAME", "gateway-host");
  });

  it("uses local custom models and aliases without resolving proxy or dialing known self", async () => {
    mocks.getConnections.mockResolvedValue([compatible("openai-compatible-custom", "https://public-gateway.invalid/api/v1")]);
    mocks.getCustomModels.mockResolvedValue([{ id: "local", providerAlias: "custom" }]);
    mocks.getModelAliases.mockResolvedValue({ chosen: "custom/mapped" });
    const response = await getV1Models(new Request("http://localhost/v1/models"));
    expect(response.status).toBe(200);
    expect((await response.json()).data.map((model) => model.id)).toEqual(expect.arrayContaining(["custom/local", "custom/mapped"]));
    expect(mocks.resolveProxy).not.toHaveBeenCalled();
    expect(mocks.proxyFetch).not.toHaveBeenCalled();
  });

  it("cuts reentrant alias discovery when no recursion header is received", async () => {
    const conn = compatible("openai-compatible-custom", "https://unconfigured-alias.invalid/v1");
    mocks.getConnections.mockResolvedValue([conn]);
    mocks.getCustomModels.mockResolvedValue([{ id: "local", providerAlias: "custom" }]);
    let nestedBody;
    mocks.proxyFetch.mockImplementationOnce(async () => {
      nestedBody = await (await getV1Models(new Request("http://localhost/v1/models"))).json();
      return json(nestedBody);
    });
    const response = await getV1Models(new Request("http://localhost/v1/models"));
    expect(response.status).toBe(200);
    expect(nestedBody.data.map((model) => model.id)).toContain("custom/local");
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);
  });

  it("ignores unverified control headers while preserving normal remote auth and proxy policy", async () => {
    const conn = compatible("anthropic-compatible-custom", "https://external.invalid/v1");
    mocks.getConnections.mockResolvedValue([conn]);
    mocks.proxyFetch.mockResolvedValueOnce(json({ data: [{ id: "remote" }] }));
    const response = await getV1Models(new Request("http://localhost/v1/models", { headers: {
      host: "external.invalid",
      "x-forwarded-host": "external.invalid",
      "x-9r-internal-models-fetch": "1",
    } }));
    expect(response.status).toBe(200);
    expect((await response.json()).data.map((model) => model.id)).toContain("custom/remote");
    expect(mocks.resolveProxy).toHaveBeenCalledWith(conn.providerSpecificData);
    expect(mocks.proxyFetch).toHaveBeenCalledWith("https://external.invalid/v1/models", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer provider-key", "x-api-key": "provider-key", "x-9r-internal-models-fetch": "1" }),
    }), proxy);
  });
});

describe("retained Kiro and OpenCode Zen quota dispatch", () => {
  it("forwards Kiro API-key auth and full proxy options", async () => {
    mocks.proxyFetch.mockResolvedValueOnce(json({ usageBreakdownList: [{ resourceType: "AGENTIC_REQUEST", currentUsageWithPrecision: 25, usageLimitWithPrecision: 100 }] }));
    const usage = await getUsageForProvider({ provider: "kiro", apiKey: "kiro-key", providerSpecificData: { authMethod: "api_key" } }, proxy);
    expect(usage.quotas.agentic_request.remaining).toBe(75);
    expect(mocks.proxyFetch.mock.calls[0][1].headers).toMatchObject({ Authorization: "Bearer kiro-key", tokentype: "API_KEY" });
    expect(mocks.proxyFetch.mock.calls[0][2]).toBe(proxy);
  });

  it("restores OpenCode Zen rolling quotas with bearer auth and proxy forwarding", async () => {
    mocks.proxyFetch.mockResolvedValueOnce(json({ usage: { rolling: { percent: 25, resetsAt: "2026-12-01T00:00:00Z" } } }));
    const usage = await getUsageForProvider({ provider: "opencode-zen", apiKey: "zen-key" }, proxy);
    expect(usage.quotas.Rolling.remainingPercentage).toBe(75);
    expect(mocks.proxyFetch).toHaveBeenCalledWith("https://opencode.ai/zen/v1/usage", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer zen-key" }) }), proxy);
  });
});
