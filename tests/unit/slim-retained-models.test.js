import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/services/tokenRefresh.js", () => ({ refreshKiroToken: vi.fn() }));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { refreshKiroToken } from "../../open-sse/services/tokenRefresh.js";
import { clearKiroModelCache, resolveKiroModels } from "../../open-sse/services/kiroModels.js";
import { hasRetainedModelFetcher, resolveRetainedModels } from "../../open-sse/services/retainedModels.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});
const proxy = { proxyPoolId: "strict-pool", strictProxy: true, connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.invalid:8080" };

beforeEach(() => {
  vi.resetAllMocks();
  clearKiroModelCache();
});

describe("retained Kiro catalog", () => {
  it("expands account models, forwards strict proxy and API-key auth without a placeholder profile", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ models: [
      { modelId: "claude-test", modelName: "Claude Test", rateMultiplier: 2, tokenLimits: { maxInputTokens: 123456 } },
      { modelId: "auto", modelName: "Auto" },
    ] }));
    const credentials = { apiKey: "api-key", providerSpecificData: { authMethod: "api_key", region: "eu-west-1" } };
    const result = await resolveKiroModels(credentials, { proxyOptions: proxy });
    expect(result.models.map((m) => m.id)).toEqual([
      "claude-test", "claude-test-thinking", "claude-test-agentic", "claude-test-thinking-agentic", "auto", "auto-thinking",
    ]);
    expect(result.models[0]).toMatchObject({ contextLength: 123456, rateMultiplier: 2, upstreamModelId: "claude-test" });
    const [url, options, actualProxy] = proxyAwareFetch.mock.calls[0];
    expect(url).toBe("https://q.eu-west-1.amazonaws.com/ListAvailableModels?origin=AI_EDITOR");
    expect(options.headers).toMatchObject({ Authorization: "Bearer api-key", tokentype: "API_KEY" });
    expect(actualProxy).toBe(proxy);
    await resolveKiroModels(credentials, { proxyOptions: proxy });
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it("uses external-idp auth and profile region and forwards policy through refresh plus retry", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ error: "expired" }, 401))
      .mockResolvedValueOnce(json({ models: [{ modelId: "fresh-model" }] }));
    refreshKiroToken.mockResolvedValueOnce({ accessToken: "fresh", refreshToken: "new-refresh", expiresIn: 3600, providerSpecificData: { refreshedFlag: true } });
    const credentials = { accessToken: "expired", refreshToken: "old-refresh", providerSpecificData: {
      authMethod: "external_idp", profileArn: "arn:aws:codewhisperer:ap-southeast-1:123:profile/test",
    } };
    const onCredentialsRefreshed = vi.fn();
    const result = await resolveKiroModels(credentials, { proxyOptions: proxy, onCredentialsRefreshed });
    expect(result.models[0].id).toBe("fresh-model");
    expect(refreshKiroToken).toHaveBeenCalledWith("old-refresh", expect.objectContaining({ authMethod: "external_idp" }), undefined, proxy);
    expect(onCredentialsRefreshed).toHaveBeenCalledWith({ accessToken: "fresh", refreshToken: "new-refresh", expiresIn: 3600, providerSpecificData: { refreshedFlag: true } });
    for (const [url, options, actualProxy] of proxyAwareFetch.mock.calls) {
      expect(new URL(url).hostname).toBe("q.ap-southeast-1.amazonaws.com");
      expect(options.headers.TokenType).toBe("EXTERNAL_IDP");
      expect(actualProxy).toBe(proxy);
    }
    expect(proxyAwareFetch.mock.calls[1][1].headers.Authorization).toBe("Bearer fresh");
    expect(credentials.accessToken).toBe("fresh");
    expect(credentials.providerSpecificData).toMatchObject({ authMethod: "external_idp", refreshedFlag: true });
  });

  it("falls back safely without directly replaying a proxy-policy failure", async () => {
    proxyAwareFetch.mockRejectedValueOnce(new Error("strict proxy unavailable"));
    await expect(resolveKiroModels({ accessToken: "token" }, { proxyOptions: proxy })).resolves.toBeNull();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(refreshKiroToken).not.toHaveBeenCalled();
  });

  it("falls back when refresh throws rather than breaking the models endpoint", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ error: "expired" }, 401));
    refreshKiroToken.mockRejectedValueOnce(new Error("strict refresh proxy unavailable"));
    await expect(resolveKiroModels({ accessToken: "expired", refreshToken: "refresh" }, { proxyOptions: proxy })).resolves.toBeNull();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it("sanitizes the region host and forwards pre-aborted cancellation", async () => {
    const controller = new AbortController();
    controller.abort("cancelled");
    proxyAwareFetch.mockResolvedValueOnce(json({ models: [] }));
    await resolveKiroModels({ accessToken: "token", providerSpecificData: { region: "evil.invalid/path" } }, { signal: controller.signal });
    expect(new URL(proxyAwareFetch.mock.calls[0][0]).hostname).toBe("q.us-east-1.amazonaws.com");
    expect(proxyAwareFetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("does not fetch without credentials", async () => {
    await expect(resolveKiroModels({})).resolves.toBeNull();
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });
});

describe("retained generic catalog", () => {
  it("uses only retained registry endpoints and strips non-chat models", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ data: [
      { id: "vendor/chat-model", architecture: { output_modalities: ["text"] } },
      { id: "vendor/chat-model" },
      { id: "vendor/vision-chat", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
      { id: "vendor/image-only", architecture: { output_modalities: ["image"] } },
      { id: "text-embedding-3-large" },
      { id: "vendor/other", type: "tts" },
    ] }));
    const result = await resolveRetainedModels({ provider: "openrouter", apiKey: "key" }, { proxyOptions: proxy });
    expect(result.models.map((m) => m.id)).toEqual(["vendor/chat-model", "vendor/vision-chat"]);
    expect(proxyAwareFetch).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", expect.objectContaining({
      headers: { Accept: "application/json", Authorization: "Bearer key" },
    }), proxy);
    expect(hasRetainedModelFetcher("cursor")).toBe(false);
    expect(hasRetainedModelFetcher("codex")).toBe(false);
    expect(hasRetainedModelFetcher("nous")).toBe(false);
    await expect(resolveRetainedModels({ provider: "cursor", apiKey: "key" })).resolves.toBeNull();
  });

  it("keeps OpenCode's historically free union alias and zero-price models but not paid/media models", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ data: [
      { id: "union-alpha" }, { id: "muse-spark-1.3-contributor-free" },
      { id: "new-free-tier", pricing: { prompt: "0", completion: "0" } },
      { id: "paid", pricing: { prompt: "1", completion: "1" } },
      { id: "image-free", architecture: { output_modalities: ["image"] } },
    ] }));
    const result = await resolveRetainedModels({ provider: "opencode" }, { proxyOptions: proxy });
    expect(result.models.map((m) => m.id)).toEqual(["union-alpha", "muse-spark-1.3-contributor-free", "new-free-tier"]);
    expect(proxyAwareFetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it("handles Ollama tags and Kilo org headers while forwarding proxy policy", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ models: [{ name: "glm-5:cloud" }] }))
      .mockResolvedValueOnce(json({ data: [{ id: "chat" }] }));
    expect((await resolveRetainedModels({ provider: "ollama", apiKey: "ollama-key" }, { proxyOptions: proxy })).models[0].id).toBe("glm-5:cloud");
    await resolveRetainedModels({ provider: "kilocode", accessToken: "oauth", providerSpecificData: { orgId: "org-1" } }, { proxyOptions: proxy });
    expect(proxyAwareFetch.mock.calls[0][0]).toBe("https://ollama.com/api/tags");
    expect(proxyAwareFetch.mock.calls[1][1].headers).toMatchObject({ Authorization: "Bearer oauth", "X-Kilocode-OrganizationID": "org-1" });
    expect(proxyAwareFetch.mock.calls[1][2]).toBe(proxy);
  });
});
