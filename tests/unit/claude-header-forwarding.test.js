/** Retained Anthropic-compatible auth, model beta, host stripping and native transport contracts. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { CLAUDE_API_HEADERS, ANTHROPIC_API_VERSION } from "../../open-sse/providers/shared.js";

// Header-only executor tests must not install the transport's global fetch patch.
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
import { DefaultExecutor } from "../../open-sse/executors/default.js";

const official = "https://api.anthropic.com/v1";
const custom = "https://myproxy.example.com/v1";
const executor = () => new DefaultExecutor("anthropic-compatible-test");
const credentials = (baseUrl = custom, extra = {}) => ({
  apiKey: "synthetic-api-key",
  providerSpecificData: { baseUrl },
  // Explicit gateway input makes stripping assertions non-vacuous without a
  // retired first-party provider supplying its static fingerprint.
  runtimeTransport: {
    headers: {
      ...CLAUDE_API_HEADERS,
      "X-App": "cli",
      "anthropic-dangerous-direct-browser-access": "true",
      "X-Gateway": "preserve",
    },
    auth: {
      apiKey: { header: "x-api-key", scheme: "raw" },
      oauth: { header: "Authorization", scheme: "bearer" },
      anthropicVersion: true,
    },
  },
  ...extra,
});
const betas = (headers) => (headers["Anthropic-Beta"] || headers["anthropic-beta"] || "").split(",");

describe("DefaultExecutor.buildHeaders — retained Anthropic-compatible nodes", () => {
  it("uses the shared version and API-key auth without a model", () => {
    const headers = executor().buildHeaders(credentials(official), true);
    expect(headers["Anthropic-Version"]).toBe(ANTHROPIC_API_VERSION);
    expect(headers["x-api-key"]).toBe("synthetic-api-key");
    expect(headers.Authorization).toBeUndefined();
  });

  it.each(["claude-opus-5", "claude-sonnet-5"])("adds heavy-agent beta flags for %s", (model) => {
    const flags = betas(executor().buildHeaders(credentials(), true, undefined, model));
    expect(flags).toContain("advanced-tool-use-2025-11-20");
    expect(flags).toContain("effort-2025-11-24");
  });

  it.each(["claude-haiku-4-5-20251001", "claude-fable-5"])("omits heavy-agent flags for %s", (model) => {
    const flags = betas(executor().buildHeaders(credentials(official), true, undefined, model));
    expect(flags).not.toContain("advanced-tool-use-2025-11-20");
    expect(flags).not.toContain("effort-2025-11-24");
    expect(flags).toContain("claude-code-20250219");
  });

  it("uses Bearer auth for an OAuth credential without an API key", () => {
    const headers = executor().buildHeaders(credentials(official, { apiKey: undefined, accessToken: "synthetic-access" }), true);
    expect(headers.Authorization).toBe("Bearer synthetic-access");
    expect(headers["x-api-key"]).toBeUndefined();
  });

  it.each([true, false])("sets the SSE Accept header only when stream=%s", (stream) => {
    const headers = executor().buildHeaders(credentials(), stream);
    expect(headers.Accept).toBe(stream ? "text/event-stream" : undefined);
  });

  it("does not inject a retired first-party session fingerprint into a gateway", () => {
    const headers = executor().buildHeaders(credentials(), true, undefined, "claude-opus-5", {
      metadata: { user_id: '{"session_id":"synthetic-session"}' },
    });
    expect(headers["x-claude-code-session-id"]).toBeUndefined();
  });
});

describe("DefaultExecutor.buildHeaders — anthropic-compatible stripping", () => {
  it("strips first-party identity headers for a non-Anthropic host", () => {
    const headers = executor().buildHeaders(credentials(), true);
    expect(headers["x-app"]).toBeUndefined();
    expect(headers["X-App"]).toBeUndefined();
    expect(headers["anthropic-dangerous-direct-browser-access"]).toBeUndefined();
    expect(headers["Anthropic-Dangerous-Direct-Browser-Access"]).toBeUndefined();
    expect(headers["X-Gateway"]).toBe("preserve");
    expect(headers["x-api-key"]).toBe("synthetic-api-key");
    expect(headers.Authorization).toBe("Bearer synthetic-api-key");
  });

  it("removes only the first-party beta and preserves other declared flags", () => {
    const flags = betas(executor().buildHeaders(credentials(), false));
    expect(flags).not.toContain("claude-code-20250219");
    expect(flags).toContain("interleaved-thinking-2025-05-14");
  });

  it.each([official, ""])("keeps official-host headers for baseUrl=%s", (baseUrl) => {
    const headers = executor().buildHeaders(credentials(baseUrl), true);
    expect(headers["Anthropic-Version"]).toBe(ANTHROPIC_API_VERSION);
    expect(headers["X-App"]).toBe("cli");
    expect(headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(betas(headers)).toContain("claude-code-20250219");
  });

  it("sends model-required context-management beta on a custom host without first-party identity", () => {
    const flags = betas(executor().buildHeaders(credentials(), true, undefined, "claude-opus-5"));
    expect(flags).toContain("context-management-2025-06-27");
    expect(flags).not.toContain("claude-code-20250219");
  });

  it("gates model-specific betas on the model rather than the provider prefix", () => {
    const flags = betas(executor().buildHeaders(credentials(), true, undefined, "kimi-k3"));
    expect(flags).not.toContain("context-management-2025-06-27");
  });
});

describe("proxyAwareFetch — native transport while optional TLS spoofing is disabled", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["https://api.anthropic.com/v1/messages", false],
    ["https://api.anthropic.com/v1/messages", true],
    ["https://openrouter.ai/api/v1/chat/completions", false],
  ])("forwards %s stream=%s through mocked native fetch", async (url, stream) => {
    const response = new Response(JSON.stringify({ id: "synthetic-response" }), { status: 200 });
    const nativeFetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", nativeFetch);
    vi.stubEnv("NO_PROXY", "*");
    vi.resetModules();
    const { proxyAwareFetch } = await vi.importActual("../../open-sse/utils/proxyFetch.js");
    const options = {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(stream ? { Accept: "text/event-stream" } : {}) },
      body: JSON.stringify({ model: "synthetic-model", messages: [] }),
    };
    const result = await proxyAwareFetch(url, options);
    expect(nativeFetch).toHaveBeenCalledExactlyOnceWith(url, options);
    expect(result).toBe(response);
    expect(await result.json()).toEqual({ id: "synthetic-response" });
  });

  it("propagates a native transport failure without an unmocked fallback", async () => {
    const nativeFetch = vi.fn().mockRejectedValue(new Error("synthetic native failure"));
    vi.stubGlobal("fetch", nativeFetch);
    vi.stubEnv("NO_PROXY", "*");
    vi.resetModules();
    const { proxyAwareFetch } = await vi.importActual("../../open-sse/utils/proxyFetch.js");
    await expect(proxyAwareFetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }))
      .rejects.toThrow("synthetic native failure");
    expect(nativeFetch).toHaveBeenCalledOnce();
  });
});
