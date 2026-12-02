import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  applyOutboundProxyEnv: vi.fn(),
  getComboModels: vi.fn(),
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: mocks.applyOutboundProxyEnv }));
vi.mock("@/sse/services/model.js", () => ({
  getComboModels: mocks.getComboModels,
  getModelInfo: async () => ({ provider: "glm", model: "glm-5.3" }),
}));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: () => null,
  isValidApiKey: vi.fn(),
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null,
  enforceKeyAccess: async () => null,
  filterAdapterModels: async (_key, models) => models,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("open-sse/utils/bypassHandler.js", () => ({ handleBypassRequest: () => null }));

const chatRequest = () => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({ model: "glm/glm-5.3", messages: [{ role: "user", content: "test" }] }),
});

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.getSettings.mockResolvedValue({});
  mocks.getComboModels.mockResolvedValue(null);
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "test-account" });
  mocks.handleChatCore.mockImplementation(async () => ({ success: true, response: new Response() }));
});

afterEach(() => vi.restoreAllMocks());

describe("chat outbound proxy cold start", () => {
  it("waits for policy on the first request and shares initialization with startup", async () => {
    const scheduled = [];
    const immediate = vi.spyOn(globalThis, "setImmediate").mockImplementation((callback) => {
      scheduled.push(callback);
    });
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    immediate.mockRestore();

    const reading = Promise.withResolvers();
    const release = Promise.withResolvers();
    const policy = { outboundProxyEnabled: true, outboundProxyUrl: "http://proxy.invalid:8080" };
    mocks.getSettings.mockResolvedValueOnce({}).mockImplementationOnce(() => {
      reading.resolve();
      return release.promise;
    });
    const response = handleChat(chatRequest());
    await reading.promise;
    expect(scheduled).toHaveLength(1);
    scheduled[0]();
    expect(mocks.getSettings).toHaveBeenCalledTimes(2);
    expect(mocks.getComboModels).not.toHaveBeenCalled();
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();

    release.resolve(policy);
    expect((await response).status).toBe(200);
    expect(mocks.applyOutboundProxyEnv).toHaveBeenCalledExactlyOnceWith(policy);
    expect(mocks.applyOutboundProxyEnv.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.getProviderCredentials.mock.invocationCallOrder[0]);
    expect(mocks.getSettings).toHaveBeenCalledTimes(3);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });

  it("returns 503 without resolving or dialing on failed initialization, then retries", async () => {
    const immediate = vi.spyOn(globalThis, "setImmediate").mockImplementation(() => {});
    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    immediate.mockRestore();
    mocks.getSettings.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("settings DB unavailable"));

    const response = await handleChat(chatRequest());
    expect(response.status).toBe(503);
    expect(mocks.getComboModels).not.toHaveBeenCalled();
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();

    expect((await handleChat(chatRequest())).status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
  });
});
