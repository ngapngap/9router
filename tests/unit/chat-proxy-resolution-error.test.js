import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getSettings: vi.fn(),
  getProxyPoolById: vi.fn(),
  refresh: vi.fn(),
  dial: vi.fn(),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getSettings: mocks.getSettings,
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
  getProxyPools: vi.fn(),
}));
vi.mock("@/models", () => ({ getProxyPoolById: mocks.getProxyPoolById }));
vi.mock("@/sse/services/model.js", () => ({
  getComboModels: async () => null,
  getModelInfo: async (model) => {
    const [provider, name] = model.split("/");
    return { provider, model: name };
  },
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null,
  enforceKeyAccess: async () => null,
  filterAdapterModels: async (_key, models) => models,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: mocks.refresh,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.dial }));
vi.mock("open-sse/utils/bypassHandler.js", () => ({ handleBypassRequest: () => null }));

const { resolveConnectionProxyConfig } = await import("../../src/lib/network/connectionProxy.js");
const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSettings.mockResolvedValue({ providerStrategies: { opencode: { proxyPoolId: "pool" } } });
  mocks.getProviderConnections.mockResolvedValue([{
    id: "test-account",
    providerSpecificData: { proxyPoolId: "pool" },
  }]);
  mocks.getProxyPoolById.mockRejectedValue(new Error("pool DB unavailable"));
});

describe("proxy resolver database failures", () => {
  it("keeps the failed pool intent distinct from a verified direct route", async () => {
    expect(await resolveConnectionProxyConfig({ proxyPoolId: "pool" })).toMatchObject({
      source: "error", proxyPoolId: "pool", strictProxy: true,
    });
    expect(await resolveConnectionProxyConfig({ proxyPoolId: "__none__" })).toMatchObject({
      source: "none", proxyPoolId: null, strictProxy: false,
    });
  });

  it.each(["glm", "opencode"])("blocks %s credential selection, refresh, and dial", async (provider) => {
    expect(await getProviderCredentials(provider)).toEqual({ proxyResolutionError: true });
    const request = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: `${provider}/test-model`, messages: [{ role: "user", content: "test" }] }),
    });
    const response = await handleChat(request);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Connection proxy policy unavailable");
    expect(mocks.getProxyPoolById).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.dial).not.toHaveBeenCalled();
  });
});
