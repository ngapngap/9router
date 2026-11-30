import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { proxyFetchMock } = vi.hoisted(() => ({ proxyFetchMock: vi.fn() }));

// All requests stop at these synthetic transports. The OS mock prevents real
// host identity reads while the real registry and Kimi header builder run.
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetchMock }));
vi.mock("../../open-sse/utils/debugLog.js", () => ({ dbg: vi.fn() }));
vi.mock("node:os", () => ({
  platform: () => "linux", arch: () => "x64", hostname: () => "synthetic-executor-host",
}));
vi.mock("../../src/lib/oauth/providers.js", () => ({
  fetchKiroProfileArn: vi.fn(() => { throw new Error("Unexpected profile discovery in executor regression"); }),
}));
// The translator is pure; isolate its self-registration from unrelated formats.
vi.mock("../../open-sse/translator/index.js", () => ({ register: vi.fn() }));

const load = async () => {
  const [{ DefaultExecutor }, { PROVIDERS }, { resolveTransport }] = await Promise.all([
    import("../../open-sse/executors/default.js"),
    import("../../open-sse/config/providers.js"),
    import("../../open-sse/services/provider.js"),
  ]);
  return { DefaultExecutor, PROVIDERS, resolveTransport };
};
const messages = () => [{ role: "user", content: "synthetic request" }];
const response = (body = {}, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});
const proxyOptions = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.example.test:8080", strictProxy: true };
let fetchMock;
let log;

beforeEach(() => {
  vi.resetModules();
  proxyFetchMock.mockReset().mockRejectedValue(new Error("Unexpected proxy request in executor regression"));
  fetchMock = vi.fn().mockRejectedValue(new Error("Unexpected fetch in executor regression"));
  vi.stubGlobal("fetch", fetchMock);
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function expectKimiHeaders(headers, deviceId) {
  expect(headers).toMatchObject({
    "X-Msh-Platform": "9router", "X-Msh-Device-Id": deviceId,
    "X-Msh-Device-Name": "synthetic-executor-host", "X-Msh-Device-Model": "Linux x64",
  });
  expect(headers["X-Msh-Version"]).toBeTypeOf("string");
  expect(headers["X-Msh-Version"].length).toBeGreaterThan(0);
}

describe("retained registry auth hooks", () => {
  it.each(["apiKey", "accessToken"])("Kimi default Claude transport keeps a stable device id with %s auth", async (authType) => {
    const { DefaultExecutor, PROVIDERS } = await load();
    expect(PROVIDERS.kimi.auth.hooks).toContain("kimiHeaders");
    const executor = new DefaultExecutor("kimi");
    const credentials = { [authType]: "synthetic-kimi-token", providerSpecificData: { deviceId: " stable-kimi-device " } };
    proxyFetchMock.mockResolvedValue(response());

    for (let attempt = 0; attempt < 2; attempt++) {
      await executor.execute({ model: "kimi-for-coding", body: { messages: messages(), max_tokens: 64 }, stream: false, credentials });
    }

    expect(proxyFetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of proxyFetchMock.mock.calls) {
      expect(url).toBe("https://api.kimi.com/coding/v1/messages?beta=true");
      expectKimiHeaders(init.headers, "stable-kimi-device");
      expect(init.headers["x-api-key"]).toBe("synthetic-kimi-token");
      expect(init.headers).not.toHaveProperty("Authorization");
      expect(init.headers["Anthropic-Version"]).toBe("2023-06-01");
    }
    expect(credentials.providerSpecificData.deviceId).toBe(" stable-kimi-device ");
    expect(PROVIDERS.kimi.headers).not.toHaveProperty("X-Msh-Device-Id");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { format: "openai", url: "https://api.kimi.com/coding/v1/chat/completions", header: "Authorization", token: "Bearer synthetic-runtime-token" },
    { format: "claude", url: "https://api.kimi.com/coding/v1/messages?beta=true", header: "x-api-key", token: "synthetic-runtime-token" },
    { format: "openai-responses", url: "https://api.kimi.com/coding/v1/responses", header: "Authorization", token: "Bearer synthetic-runtime-token" },
  ])("Kimi runtime $format descriptor applies its own hooks and auth", async ({ format, url, header, token }) => {
    const { DefaultExecutor, resolveTransport } = await load();
    const runtimeTransport = resolveTransport("kimi", format);
    expect(runtimeTransport).not.toBeNull();
    expect(runtimeTransport.auth.hooks).toContain("kimiHeaders");
    const credentials = {
      accessToken: "synthetic-runtime-token", runtimeTransport,
      providerSpecificData: { deviceId: "runtime-kimi-device" },
    };
    proxyFetchMock.mockResolvedValueOnce(response());

    await new DefaultExecutor("kimi").execute({ model: "kimi-for-coding", body: { messages: messages() }, stream: true, credentials });

    const [actualUrl, init] = proxyFetchMock.mock.calls[0];
    expect(actualUrl).toBe(url);
    expectKimiHeaders(init.headers, "runtime-kimi-device");
    expect(init.headers[header]).toBe(token);
    expect(init.headers.Accept).toBe("text/event-stream");
    expect(init.headers).not.toHaveProperty(header === "Authorization" ? "x-api-key" : "Authorization");
    expect(runtimeTransport.headers || {}).not.toHaveProperty("X-Msh-Device-Id");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("auth is applied after dynamic hooks so a hook cannot replace the credential token", async () => {
    const { DefaultExecutor, resolveTransport } = await load();
    const headersModule = await import("../../open-sse/config/appConstants.js");
    const original = headersModule.buildKimiHeaders;
    vi.spyOn(headersModule, "buildKimiHeaders").mockImplementation((deviceId) => ({
      ...original(deviceId), Authorization: "Bearer synthetic-hook-value",
    }));

    const headers = new DefaultExecutor("kimi").buildHeaders({
      accessToken: "synthetic-real-credential", runtimeTransport: resolveTransport("kimi", "openai"),
      providerSpecificData: { deviceId: "ordered-device" },
    }, false);

    expectKimiHeaders(headers, "ordered-device");
    expect(headers.Authorization).toBe("Bearer synthetic-real-credential");
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Kilo Code sends its stored organization and keeps credential Bearer precedence", async () => {
    const { DefaultExecutor, PROVIDERS } = await load();
    expect(PROVIDERS.kilocode.auth.hooks).toContain("kilocodeOrg");
    proxyFetchMock.mockResolvedValueOnce(response());
    await new DefaultExecutor("kilocode").execute({
      model: "openai/gpt-4.1", body: { messages: messages() }, stream: false,
      credentials: {
        apiKey: "synthetic-kilo-key", accessToken: "synthetic-unused-oauth",
        providerSpecificData: { orgId: "synthetic-kilo-org" },
      },
    });

    const [url, init] = proxyFetchMock.mock.calls[0];
    expect(url).toBe("https://api.kilo.ai/api/openrouter/chat/completions");
    expect(init.headers["X-Kilocode-OrganizationID"]).toBe("synthetic-kilo-org");
    expect(init.headers.Authorization).toBe("Bearer synthetic-kilo-key");
    expect(init.headers).not.toHaveProperty("X-Msh-Device-Id");
    expect(PROVIDERS.kilocode.headers).not.toHaveProperty("X-Kilocode-OrganizationID");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, { orgId: "" }])("Kilo Code does not invent an organization for %j", async (providerSpecificData) => {
    const { DefaultExecutor } = await load();
    const headers = new DefaultExecutor("kilocode").buildHeaders({ accessToken: "synthetic-kilo-token", providerSpecificData }, false);
    expect(headers.Authorization).toBe("Bearer synthetic-kilo-token");
    expect(headers).not.toHaveProperty("X-Kilocode-OrganizationID");
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Kimi executor 401-refresh contract", () => {
  it.each(["kimi", "kimi-coding"])("%s uses real device-flow refresh with stable headers and no client_secret", async (provider) => {
    const { DefaultExecutor, PROVIDERS } = await load();
    const { refreshKimiToken } = await import("../../open-sse/services/tokenRefresh/providers.js");
    expect(PROVIDERS.kimi.refreshUrl).toBe("https://auth.kimi.com/api/oauth/token");
    const credentials = {
      accessToken: "synthetic-expired-access", refreshToken: "synthetic-old-refresh",
      providerSpecificData: { deviceId: " stable-retry-device " },
    };
    // A shared helper must still exclude a secret introduced by a fork/config.
    const previousSecret = PROVIDERS.kimi.clientSecret;
    PROVIDERS.kimi.clientSecret = "synthetic-must-not-send";
    fetchMock.mockResolvedValueOnce(response({ access_token: "synthetic-new-access", refresh_token: "synthetic-new-refresh", expires_in: 7200 }));
    let result;
    try {
      result = await new DefaultExecutor(provider).refreshCredentials(credentials, log);
      const shared = await refreshKimiToken(credentials.refreshToken, credentials, log);
      expect(shared).toEqual(result);
    } finally {
      if (previousSecret === undefined) delete PROVIDERS.kimi.clientSecret;
      else PROVIDERS.kimi.clientSecret = previousSecret;
    }

    expect(result).toEqual({ accessToken: "synthetic-new-access", refreshToken: "synthetic-new-refresh", expiresIn: 7200 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://auth.kimi.com/api/oauth/token");
    expectKimiHeaders(init.headers, "stable-retry-device");
    expect(init.headers).toMatchObject({ "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" });
    expect(Object.fromEntries(init.body.entries())).toEqual({
      grant_type: "refresh_token", refresh_token: "synthetic-old-refresh", client_id: PROVIDERS.kimi.clientId,
    });
    expect(init.body.has("client_secret")).toBe(false);
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("the 401 retry path uses refreshed Kimi auth while preserving runtime identity", async () => {
    const { DefaultExecutor, resolveTransport } = await load();
    const executor = new DefaultExecutor("kimi");
    const credentials = {
      accessToken: "synthetic-expired-access", refreshToken: "synthetic-old-refresh",
      providerSpecificData: { deviceId: "retry-device" }, runtimeTransport: resolveTransport("kimi", "openai"),
    };
    const body = { model: "kimi-for-coding", messages: messages() };
    proxyFetchMock
      .mockResolvedValueOnce(response({ error: "expired" }, 401))
      .mockResolvedValueOnce(response({ access_token: "synthetic-new-access", expires_in: 3600 }))
      .mockResolvedValueOnce(response());

    const first = await executor.execute({ model: body.model, body, stream: false, credentials, proxyOptions });
    expect(first.response.status).toBe(401);
    const refreshed = await executor.refreshCredentials(credentials, log, proxyOptions);
    Object.assign(credentials, refreshed);
    const retry = await executor.execute({ model: body.model, body, stream: false, credentials, proxyOptions });

    expect(retry.response.ok).toBe(true);
    expect(proxyFetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(proxyFetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer synthetic-expired-access");
    expect(proxyFetchMock.mock.calls[1][0]).toBe("https://auth.kimi.com/api/oauth/token");
    expect(proxyFetchMock.mock.calls[2][1].headers.Authorization).toBe("Bearer synthetic-new-access");
    for (const [, init, options] of proxyFetchMock.mock.calls) {
      expectKimiHeaders(init.headers, "retry-device");
      expect(options).toBe(proxyOptions);
    }
    expect(credentials.refreshToken).toBe("synthetic-old-refresh");
  });

  it.each([400, 401, 500])("Kimi refresh HTTP %i returns null without retrying an absent grant", async (status) => {
    const { DefaultExecutor } = await load();
    fetchMock.mockResolvedValueOnce(response({ error: "synthetic-failure" }, status));
    expect(await new DefaultExecutor("kimi").refreshCredentials({ refreshToken: "synthetic-refresh" }, log)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it.each(["kimi", "kimi-coding", "kilocode", "cerebras", "ollama"])("%s skips missing/unsupported refresh credentials without network or an internal error", async (provider) => {
    const { DefaultExecutor } = await load();
    const executor = new DefaultExecutor(provider);
    expect(await executor.refreshCredentials({}, log)).toBeNull();
    if (!provider.startsWith("kimi")) expect(await executor.refreshCredentials({ refreshToken: "synthetic-unused-refresh" }, log)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("Kiro keeps its specialized metadata-aware proxied refresh implementation", async () => {
    await load();
    const { KiroExecutor } = await import("../../open-sse/executors/kiro.js");
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const executor = new KiroExecutor();
    expect(executor).not.toBeInstanceOf(DefaultExecutor);
    proxyFetchMock.mockResolvedValueOnce(response({ accessToken: "synthetic-kiro-access", expiresIn: 3600 }));

    const result = await executor.refreshCredentials({
      refreshToken: "synthetic-kiro-refresh",
      providerSpecificData: { authMethod: "idc", region: "eu-west-1", clientId: "synthetic-client", clientSecret: "synthetic-secret", profileArn: "synthetic-profile" },
    }, log, proxyOptions);

    expect(result).toEqual({ accessToken: "synthetic-kiro-access", refreshToken: "synthetic-kiro-refresh", expiresIn: 3600 });
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
    const [url, init, options] = proxyFetchMock.mock.calls[0];
    expect(url).toBe("https://oidc.eu-west-1.amazonaws.com/token");
    expect(options).toBe(proxyOptions);
    expect(JSON.parse(init.body)).toEqual({
      clientId: "synthetic-client", clientSecret: "synthetic-secret", refreshToken: "synthetic-kiro-refresh", grantType: "refresh_token",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("retained request transforms use actual registry configuration", () => {
  it("Cerebras drops rejected client metadata and assistant reasoning fields", async () => {
    const { DefaultExecutor, PROVIDERS } = await load();
    expect(PROVIDERS.cerebras.quirks.dropClientMetadata).toBe(true);
    proxyFetchMock.mockResolvedValueOnce(response());
    await new DefaultExecutor("cerebras").execute({
      model: "zai-glm-4.7", stream: false, credentials: { apiKey: "synthetic-cerebras-key" },
      body: {
        messages: [{ role: "assistant", content: "prior answer", reasoning_content: "private", reasoning: "private", reasoning_details: [] }, ...messages()],
        client_metadata: { source: "synthetic-client" },
      },
    });

    const [url, init] = proxyFetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(url).toBe("https://api.cerebras.ai/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer synthetic-cerebras-key");
    expect(body).not.toHaveProperty("client_metadata");
    expect(body.messages[0]).toEqual({ role: "assistant", content: "prior answer" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Ollama keeps the existing translator's native options, images and tool shape through default execution", async () => {
    const { DefaultExecutor, PROVIDERS } = await load();
    const { openaiToOllamaRequest } = await import("../../open-sse/translator/request/openai-to-ollama.js");
    expect(PROVIDERS.ollama.format).toBe("ollama");
    const translated = openaiToOllamaRequest("gpt-oss:120b", {
      temperature: 0.2, max_tokens: 64, top_p: 0.8,
      messages: [
        { role: "user", content: [{ type: "text", text: "synthetic image" }, { type: "image_url", image_url: { url: "data:image/png;base64,c3ludGhldGlj" } }] },
        { role: "assistant", content: "", tool_calls: [{ id: "synthetic-call", function: { name: "get_weather", arguments: '{"city":"test"}' } }] },
        { role: "tool", tool_call_id: "synthetic-call", content: "synthetic result" },
      ],
      tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
    }, true);
    proxyFetchMock.mockResolvedValueOnce(response());

    await new DefaultExecutor("ollama").execute({
      model: "gpt-oss:120b", body: translated, stream: true, credentials: { apiKey: "synthetic-ollama-key" },
    });

    const [url, init] = proxyFetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(url).toBe("https://ollama.com/api/chat");
    expect(init.headers.Authorization).toBe("Bearer synthetic-ollama-key");
    expect(body).toEqual(translated);
    expect(body.options).toEqual({ temperature: 0.2, num_predict: 64, top_p: 0.8 });
    expect(body.messages[0]).toEqual({ role: "user", content: "synthetic image", images: ["c3ludGhldGlj"] });
    expect(body.messages[1].tool_calls[0].function.arguments).toEqual({ city: "test" });
    expect(body.messages[2]).toEqual({ role: "tool", tool_name: "get_weather", content: "synthetic result" });
    expect(body).not.toHaveProperty("max_tokens");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
