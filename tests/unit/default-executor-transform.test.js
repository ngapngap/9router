import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

// The real proxy module can capture/patch global fetch. No transport, machine
// identity, Start Plan state, or filesystem access is needed by these tests.
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
vi.mock("../../open-sse/utils/debugLog.js", () => ({ dbg: vi.fn() }));
vi.mock("../../open-sse/config/providers.js", async (importOriginal) => {
  const config = await importOriginal();
  const providers = { ...config.PROVIDERS };
  delete providers.openai;
  return { ...config, PROVIDERS: providers };
});
vi.mock("../../open-sse/services/zcodeStart.js", () => ({
  isJwtExpired: vi.fn(),
  buildStartBody: vi.fn(),
  zcodeSourceHeaders: vi.fn(),
  startPlanConfig: vi.fn(),
  zcodeSessionId: vi.fn(),
  renameZcodeToolSearch: vi.fn(),
  invalidateGlmPlanMode: vi.fn(),
  markEmptyStream: vi.fn(),
  isEmptyStreamCooledDown: vi.fn(() => false),
  ZCODE_TOOL_SEARCH: "test-tool-search",
  ZCODE_TOOL_SEARCH_ALIAS: "test-tool-search-alias",
}));

import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { GlmExecutor } from "../../open-sse/executors/glm.js";
import { WorkBuddyExecutor, WorkBuddyAiExecutor } from "../../open-sse/executors/workbuddy.js";
import { ANTHROPIC_API_VERSION } from "../../open-sse/providers/shared.js";

const credentials = { apiKey: "synthetic-api-key" };
const messages = () => [{ role: "user", content: "test request" }];

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected live fetch in executor test"); }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("default transform pipeline", () => {
  it.each(["glm", "glm-cn"])("%s normal Coding Plan requests pass through the restored superclass transform", (provider) => {
    const executor = new GlmExecutor(provider);
    const body = { model: "glm-5.2", messages: messages(), stream: false };
    expect(executor.transformRequest(body.model, body, false, credentials)).toBe(body);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves JSON Schema fallback for a dynamic OpenAI-compatible provider", () => {
    const executor = new DefaultExecutor("openai-compatible-chat-test");
    const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
    const body = {
      model: "glm-5.2", messages: messages(),
      response_format: { type: "json_schema", json_schema: { name: "reply", schema } },
    };

    const result = executor.transformRequest(body.model, body, false, credentials);

    expect(result.response_format).toEqual({ type: "json_object" });
    expect(result.messages[0]).toMatchObject({ role: "system" });
    expect(result.messages[0].content).toContain(JSON.stringify(schema, null, 2));
    expect(result.messages[1]).toEqual(body.messages[0]);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.messages).toHaveLength(1);
  });

  it("still removes unsupported parameters and configured client metadata", () => {
    const executor = new DefaultExecutor("glm-cn");
    executor.config = { ...executor.config, quirks: { dropClientMetadata: true } };
    const body = { messages: messages(), temperature: 0.7, client_metadata: { source: "test" } };

    const result = executor.transformRequest("claude-sonnet-4-6", body, false, credentials);

    expect(result.messages).toEqual(messages());
    expect(result).not.toHaveProperty("temperature");
    expect(result).not.toHaveProperty("client_metadata");
  });

  it("still injects required reasoning placeholders without replacing existing reasoning", () => {
    const executor = new DefaultExecutor("glm-cn");
    const body = {
      messages: [
        { role: "assistant", content: "first" },
        { role: "assistant", content: "second", reasoning_content: "existing" },
        { role: "user", content: "next" },
      ],
    };

    const result = executor.transformRequest("deepseek-v4-pro", body, false, credentials);

    expect(result.messages[0].reasoning_content).toBe(" ");
    expect(result.messages[1].reasoning_content).toBe("existing");
    expect(result.messages[2]).not.toHaveProperty("reasoning_content");
    expect(body.messages[0]).not.toHaveProperty("reasoning_content");
  });

  it("preserves WorkBuddy CN stream, prompt scrub, and reasoning behavior", () => {
    const executor = new WorkBuddyExecutor();
    const result = executor.transformRequest("glm-5.2", {
      messages: [{ role: "system", content: "You are Claude Code" }, ...messages()],
      stream: false, reasoning_effort: "high",
    }, false, credentials);

    expect(result.stream).toBe(true);
    expect(result.messages[0].content).toBe("You are a helpful AI assistant that helps with software engineering tasks.");
    expect(result.reasoning_effort).toBe("high");
    expect(result.reasoning_summary).toBe("auto");
  });

  it("preserves WorkBuddy intl system identity and typed user content", () => {
    const executor = new WorkBuddyAiExecutor();
    const result = executor.transformRequest("glm-5.2", {
      messages: [{ role: "system", content: "client system" }, ...messages()],
      stream: false, reasoning_effort: "off",
    }, false, credentials);

    expect(result.stream).toBe(true);
    expect(result.messages).toEqual([
      { role: "system", content: "You are WorkBuddy." },
      { role: "user", content: [{ type: "text", text: "test request" }] },
    ]);
    expect(result).not.toHaveProperty("reasoning_effort");
  });
});

describe("dynamic compatible-node execution without a static OpenAI registry fallback", () => {
  it.each([
    { id: "openai-compatible-chat-test", apiType: "chat", expectedPath: "/chat/completions" },
    { id: "openai-compatible-responses-test", apiType: "responses", expectedPath: "/responses" },
    { id: "openai-compatible-responses-legacy", apiType: "chat", expectedPath: "/chat/completions" },
  ])("$id uses persisted endpoint type and Bearer API-key auth", async ({ id, apiType, expectedPath }) => {
    const executor = new DefaultExecutor(id);
    const body = { model: "glm-5.2", messages: messages() };
    const nodeCredentials = {
      apiKey: "synthetic-node-key",
      providerSpecificData: {
        baseUrl: "https://openai-node.example.test/v1/", nodeType: "openai-compatible", apiType, prefix: "test-node",
      },
    };

    const result = await executor.execute({ model: body.model, body, stream: true, credentials: nodeCredentials });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://openai-node.example.test/v1${expectedPath}`);
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json", Authorization: "Bearer synthetic-node-key", Accept: "text/event-stream",
    });
    expect(init.headers).not.toHaveProperty("x-api-key");
    expect(JSON.parse(init.body)).toEqual(body);
    expect(result.url).toBe(url);
    expect(result.response.ok).toBe(true);
  });

  it("uses Bearer access-token auth on OpenAI-compatible nodes without an API key", async () => {
    const executor = new DefaultExecutor("openai-compatible-chat-oauth-test");
    const body = { model: "glm-5.2", messages: messages() };
    await executor.execute({ model: body.model, body, stream: false, credentials: {
      accessToken: "synthetic-access-token",
      providerSpecificData: { baseUrl: "https://openai-node.example.test/v1", nodeType: "openai-compatible", apiType: "chat" },
    } });

    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer synthetic-access-token");
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty("Accept");
  });

  it("uses the Anthropic node URL, API key, version and safe Claude beta headers", async () => {
    const executor = new DefaultExecutor("anthropic-compatible-test");
    const body = { model: "claude-sonnet-4-6", messages: messages(), max_tokens: 128, temperature: 0.5 };
    const nodeCredentials = {
      apiKey: "synthetic-anthropic-key",
      rawHeaders: { "anthropic-beta": "client-feature-2026-01-01" },
      providerSpecificData: { baseUrl: "https://anthropic-node.example.test/v1/", nodeType: "anthropic-compatible" },
    };

    const result = await executor.execute({ model: body.model, body, stream: true, credentials: nodeCredentials });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://anthropic-node.example.test/v1/messages");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      "x-api-key": "synthetic-anthropic-key",
      Authorization: "Bearer synthetic-anthropic-key",
      "anthropic-version": ANTHROPIC_API_VERSION,
      Accept: "text/event-stream",
    });
    expect(init.headers["Anthropic-Beta"]).toContain("context-management-2025-06-27");
    expect(init.headers["Anthropic-Beta"]).toContain("client-feature-2026-01-01");
    expect(init.headers["Anthropic-Beta"]).not.toContain("claude-code-20250219");
    expect(init.headers).not.toHaveProperty("anthropic-dangerous-direct-browser-access");
    expect(init.headers).not.toHaveProperty("x-app");
    expect(JSON.parse(init.body)).not.toHaveProperty("temperature");
    expect(result.response.ok).toBe(true);
  });

  it("uses Bearer OAuth auth without creating an x-api-key for an Anthropic-compatible node", async () => {
    const executor = new DefaultExecutor("anthropic-compatible-oauth-test");
    const body = { model: "glm-5.2", messages: messages(), max_tokens: 128 };
    await executor.execute({ model: body.model, body, stream: false, credentials: {
      accessToken: "synthetic-anthropic-access",
      providerSpecificData: { baseUrl: "https://anthropic-node.example.test/v1", nodeType: "anthropic-compatible" },
    } });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://anthropic-node.example.test/v1/messages");
    expect(init.headers.Authorization).toBe("Bearer synthetic-anthropic-access");
    expect(init.headers["anthropic-version"]).toBe(ANTHROPIC_API_VERSION);
    expect(init.headers).not.toHaveProperty("x-api-key");
    expect(init.headers).not.toHaveProperty("Anthropic-Beta");
    expect(init.headers).not.toHaveProperty("Accept");
  });
});
