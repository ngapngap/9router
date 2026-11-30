// Guards forceStream moved from chatCore hardcode → PROVIDERS schema (#5).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    execute: executeMock,
    refreshCredentials: vi.fn().mockResolvedValue(null),
  })),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/utils/clientDetector.js", () => ({
  detectClientTool: vi.fn(() => null),
  isNativePassthrough: vi.fn(() => false),
}));

vi.mock("../../open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));

vi.mock("../../open-sse/utils/streamHandler.js", () => ({
  createStreamController: vi.fn(() => ({
    signal: undefined,
    handleComplete: vi.fn(),
    handleError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", () => ({
  refreshWithRetry: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  default: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/utils/toolDeduper.js", () => ({
  dedupeTools: vi.fn((tools) => ({ tools, stripped: [] })),
}));

vi.mock("../../open-sse/rtk/index.js", () => ({
  compressMessages: vi.fn(() => null),
  formatRtkLog: vi.fn(() => ""),
}));

vi.mock("../../open-sse/providers/capabilities.js", () => ({
  getCapabilitiesForModel: vi.fn(() => ({})),
}));

vi.mock("../../open-sse/translator/concerns/modality.js", () => ({
  stripUnsupportedModalities: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/concerns/prefetch.js", () => ({
  prefetchRemoteImages: vi.fn(async () => 0),
}));

vi.mock("../../open-sse/handlers/chatCore/requestDetail.js", () => ({
  buildRequestDetail: vi.fn((detail) => detail),
  extractRequestConfig: vi.fn((body, stream) => ({ body, stream })),
  saveUsageStats: vi.fn(),
  formatDoneLine: vi.fn(() => "done"),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const FORCED = ["autoclaw", "workbuddy", "workbuddy-ai", "opencode"];
const NOT_FORCED = [
  "cerebras", "fireworks", "glm", "glm-cn", "kilocode", "kimi", "kiro",
  "nvidia", "ollama", "opencode-go", "opencode-zen", "openrouter",
];
const MODEL = "deepseek-v4.1-flash";
const USAGE = { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 };

function makeOptions(provider, bodyStream) {
  const body = { model: MODEL, messages: [{ role: "user", content: "hello" }] };
  if (bodyStream !== undefined) body.stream = bodyStream;
  return {
    body,
    modelInfo: { provider, model: MODEL },
    credentials: { accessToken: "test-access", providerSpecificData: {} },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: { accept: "application/json" },
    },
    connectionId: "test-connection",
    onRequestSuccess: vi.fn(async () => {}),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

function upstreamSSE() {
  const chunk = (delta, finish_reason = null, usage) => ({
    id: "chatcmpl-workbuddy",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason }],
    ...(usage ? { usage } : {}),
  });
  const events = [
    chunk({ role: "assistant", content: "Hello " }),
    chunk({ content: "from WorkBuddy." }),
    chunk({}, "stop", USAGE),
  ];
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return {
    response: new Response(text, { headers: { "Content-Type": "text/event-stream" } }),
    url: "https://upstream.invalid/chat/completions",
    headers: {},
    transformedBody: null,
  };
}

// Importing chatCore's module graph can be slow under full-suite load.
describe("forceStream provider config", { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockReset();
    executeMock.mockImplementation(async () => upstreamSSE());
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected live fetch"); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("only the four retained stream-only providers force streaming", async () => {
    const { PROVIDERS } = await import("../../open-sse/config/providers.js");
    const forcedIds = Object.entries(PROVIDERS).filter(([, config]) => config.forceStream === true).map(([id]) => id);
    expect(forcedIds.sort()).toEqual([...FORCED].sort());
    for (const id of FORCED) expect(PROVIDERS[id].forceStream, `${id} forced`).toBe(true);
    for (const id of NOT_FORCED) {
      expect(PROVIDERS[id], `${id} remains registered`).toBeDefined();
      expect(PROVIDERS[id].forceStream, `${id} not forced`).not.toBe(true);
    }
    for (const id of ["openai", "codex", "commandcode"]) {
      expect(PROVIDERS[id], `${id} was not restored just for forceStream`).toBeUndefined();
    }
  });

  describe.each(["workbuddy", "workbuddy-ai"])("%s JSON client", (provider) => {
    it.each([undefined, false])("forces upstream SSE and returns real completion JSON when stream is %s", async (bodyStream) => {
      const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
      const options = makeOptions(provider, bodyStream);
      const result = await handleChatCore(options);

      expect(executeMock).toHaveBeenCalledTimes(1);
      // chatCore passes the forced flag to the executor. The specialized
      // WorkBuddy executor owns setting body.stream on the upstream wire body.
      expect(executeMock.mock.calls[0][0]).toMatchObject({ stream: true, body: { model: MODEL } });
      expect(result.success).toBe(true);
      expect(result.response.status).toBe(200);
      expect(result.response.headers.get("content-type")).toBe("application/json");
      expect(await result.response.json()).toEqual({
        id: "chatcmpl-workbuddy",
        object: "chat.completion",
        created: 1_700_000_000,
        model: MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "Hello from WorkBuddy." }, finish_reason: "stop" }],
        usage: USAGE,
      });
      expect(options.onRequestSuccess).toHaveBeenCalledTimes(1);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });
});
