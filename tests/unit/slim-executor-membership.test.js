import { afterEach, describe, expect, it, vi } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/utils/debugLog.js", () => ({ dbg: vi.fn() }));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { CodexExecutor, DefaultExecutor, getExecutor, hasSpecializedExecutor } from "../../open-sse/executors/index.js";
import { getTargetFormat, resolveTransport } from "../../open-sse/services/provider.js";

const specialized = ["autoclaw", "codex", "glm", "workbuddy", "workbuddy-ai", "kiro", "opencode", "opencode-go", "opencode-zen"];

afterEach(() => vi.unstubAllGlobals());

describe("executor membership uses only declared own keys", () => {
  it.each(["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "__defineGetter__"])("does not return inherited Object members for %s", (provider) => {
    const fetchTrap = vi.fn(() => { throw new Error("Unexpected network in executor lookup"); });
    vi.stubGlobal("fetch", fetchTrap);
    expect(hasSpecializedExecutor(provider)).toBe(false);
    const executor = getExecutor(provider);
    expect(executor).toBeInstanceOf(DefaultExecutor);
    expect(executor.provider).toBe(provider);
    expect(executor.config).toEqual({});
    expect(getTargetFormat(provider)).toBe("openai");
    expect(resolveTransport(provider, "claude")).toBeNull();
    expect(getExecutor(provider)).toBe(executor);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it.each(REGISTRY.map(({ id }) => id))("preserves retained dispatch and caching for %s", (provider) => {
    const executor = getExecutor(provider);
    expect(hasSpecializedExecutor(provider)).toBe(specialized.includes(provider));
    expect(executor.provider).toBe(provider);
    expect(getExecutor(provider)).toBe(executor);
    if (!specialized.includes(provider)) expect(executor).toBeInstanceOf(DefaultExecutor);
  });

  it.each(["openai-compatible-synthetic", "anthropic-compatible-synthetic"])("keeps %s dynamic compatible nodes on DefaultExecutor", (provider) => {
    expect(hasSpecializedExecutor(provider)).toBe(false);
    expect(getExecutor(provider)).toBeInstanceOf(DefaultExecutor);
    expect(getExecutor(provider).provider).toBe(provider);
  });
});

  it("has exactly nine specialized providers and dispatches Codex", () => {
    expect(REGISTRY.map(({ id }) => id).filter(hasSpecializedExecutor).sort()).toEqual([...specialized].sort());
    expect(specialized).toHaveLength(9);
    expect(getExecutor("codex")).toBeInstanceOf(CodexExecutor);
  });

  it.each([
    [200, "text/event-stream", 'event: response.output_text.delta\ndata: {"delta":"ok"}\n\n'],
    [400, "application/json", '{"error":{"message":"mock error"}}'],
  ])("uses Codex Responses transport and preserves %s response bytes", async (status, contentType, payload) => {
    proxyAwareFetch.mockResolvedValueOnce(new Response(payload, { status, headers: { "content-type": contentType } }));
    const { response, headers, url, transformedBody } = await getExecutor("codex").execute({
      model: "gpt-6-astra", body: { input: "test" }, stream: true, credentials: { accessToken: "fake" },
    });
    expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(headers).toMatchObject({ Authorization: "Bearer fake", Accept: "text/event-stream" });
    expect(headers).not.toHaveProperty("originator");
    expect(transformedBody).toMatchObject({ model: "gpt-6-astra", stream: true, store: false });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(payload);
  });
