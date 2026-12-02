import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  connections: vi.fn(),
  node: vi.fn(),
  nodes: vi.fn(),
  pool: vi.fn(),
  aliases: vi.fn(),
  combo: vi.fn(),
}));
vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init = {}) => new Response(JSON.stringify(body), {
      ...init,
      headers: { "Content-Type": "application/json", ...init.headers },
    }),
  },
}));
vi.mock("@/models", () => ({
  createProviderConnection: mocks.create,
  getProviderConnections: mocks.connections,
  getProviderNodeById: mocks.node,
  getProviderNodes: mocks.nodes,
  getProxyPoolById: mocks.pool,
}));
vi.mock("@/lib/localDb", () => ({
  getModelAliases: mocks.aliases,
  getComboByName: mocks.combo,
  getProviderNodes: mocks.nodes,
}));

import { POST } from "../../src/app/api/providers/route.js";
import { normalizeProviderId } from "../../src/lib/providerNormalization.js";
import { getModelInfo, parseModel } from "../../src/sse/services/model.js";
import { AI_PROVIDERS } from "../../src/shared/constants/providers.js";
import REGISTRY from "../../open-sse/providers/registry/index.js";

const request = (body) => new Request("https://router.test/api/providers", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const makeNode = (type, prefix) => ({
  id: `${type}-${prefix}-node`,
  type,
  prefix,
  name: "Isolated compatible node",
  apiType: "chat",
  baseUrl: "https://upstream.invalid/v1",
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected live network call"); }));
  mocks.create.mockImplementation(async (data) => ({ id: "connection-1", ...data }));
  mocks.connections.mockResolvedValue([]);
  mocks.node.mockResolvedValue(null);
  mocks.nodes.mockResolvedValue([]);
  mocks.pool.mockResolvedValue(null);
  mocks.aliases.mockResolvedValue({});
  mocks.combo.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllGlobals());

it("registers exactly seventeen static providers and only Codex chat models", () => {
  expect(REGISTRY.map(({ id }) => id).sort()).toEqual([
    "autoclaw", "cerebras", "codex", "fireworks", "glm", "glm-cn", "kilocode", "kimi",
    "kiro", "nvidia", "ollama", "opencode", "opencode-go", "opencode-zen", "openrouter",
    "workbuddy", "workbuddy-ai",
  ]);
  const codex = REGISTRY.find(({ id }) => id === "codex");
  expect(codex.alias).toBe("cx");
  expect(codex.serviceKinds).toEqual(["llm"]);
  expect(codex).not.toHaveProperty("sttConfig");
  expect(codex.display).not.toHaveProperty("kindNotice");
  expect(codex.models.every(({ kind }) => !kind || kind === "llm")).toBe(true);
});

describe("provider creation uses own retained registry membership", () => {
  it.each([
    "__proto__", "constructor", "toString", "hasOwnProperty", "valueOf",
    "unknown-slim-provider", "gemini", "xai", "xiaomi-tokenplan",
  ])("rejects %s before a repository write", async (provider) => {
    const response = await POST(request({ provider, name: "Must not persist", apiKey: "fake-key" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid provider" });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.node).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([null, {}, [], 42, ""])("rejects non-string/empty provider %j", async (provider) => {
    const response = await POST(request({ provider, name: "Must not persist", apiKey: "fake-key" }));
    expect(response.status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([
    "glm", "glm-cn", "kimi", "ollama", "fireworks", "cerebras", "nvidia", "openrouter", "opencode-go", "opencode-zen",
  ])("creates retained API-key provider %s with fixed auth fields", async (provider) => {
    const response = await POST(request({ provider, name: "Retained", apiKey: "fake-key", authType: "oauth", accessToken: "ignored" }));
    expect(response.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider, name: "Retained", apiKey: "fake-key", authType: "apikey" }));
    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty("accessToken");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["autoclaw", "workbuddy", "workbuddy-ai", "kiro", "kilocode", "codex"])("does not turn OAuth-only provider %s into an API-key connection", async (provider) => {
    expect((await POST(request({ provider, name: "Wrong flow", apiKey: "fake-key" }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(["openai-compatible", "anthropic-compatible"])("creates %s connections only from stored node configuration", async (type) => {
    const node = makeNode(type, "xmtp");
    mocks.node.mockResolvedValue(node);
    const response = await POST(request({
      provider: node.id,
      name: "Dynamic",
      apiKey: "fake-key",
      authType: "oauth",
      providerSpecificData: { baseUrl: "https://attacker.invalid", clientSecret: "not-node-config" },
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://fake-user:fake-password@proxy.invalid:8080",
      connectionNoProxy: "localhost",
    }));
    expect(response.status).toBe(201);
    expect(mocks.node).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: node.id,
      authType: "apikey",
      providerSpecificData: {
        prefix: node.prefix,
        ...(type === "openai-compatible" ? { apiType: node.apiType } : {}),
        baseUrl: node.baseUrl,
        nodeName: node.name,
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://fake-user:fake-password@proxy.invalid:8080",
        connectionNoProxy: "localhost",
      },
    }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["openai-compatible-missing", "anthropic-compatible-missing"])("rejects missing dynamic node %s before writing", async (provider) => {
    expect((await POST(request({ provider, name: "Missing", apiKey: "fake-key" }))).status).toBe(404);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("canonicalizes a retained display name before creating", async () => {
    const response = await POST(request({ provider: "  OpenRouter  ", name: "Named", apiKey: "fake-key" }));
    expect(response.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ provider: "openrouter" }));
  });
});

describe("provider normalization reads only own registry entries", () => {
  it.each(["glm", "glm-cn", "workbuddy", "workbuddy-ai", "kiro", "kimi", "openrouter"])("keeps retained id %s", (provider) => {
    expect(normalizeProviderId(` ${provider} `)).toBe(provider);
  });
  it("resolves retained names and slugs", () => {
    expect(normalizeProviderId(" GLM ")).toBe("glm");
    expect(normalizeProviderId(AI_PROVIDERS["workbuddy-ai"].name.toUpperCase())).toBe("workbuddy-ai");
    expect(normalizeProviderId("OpenRouter")).toBe("openrouter");
  });
  it("does not read inherited registry values before slug normalization", () => {
    const inherited = vi.fn(() => { throw new Error("Inherited provider getter was read"); });
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "GLM");
    Object.defineProperty(Object.prototype, "GLM", { configurable: true, get: inherited });
    try {
      expect(normalizeProviderId("GLM")).toBe("glm");
      expect(inherited).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(Object.prototype, "GLM", original);
      else delete Object.prototype.GLM;
    }
  });
  it.each(["__proto__", "constructor", "toString", "unknown-provider", "openai-compatible-custom"])("leaves unregistered input %s for explicit caller validation", (provider) => {
    expect(normalizeProviderId(` ${provider} `)).toBe(provider);
  });
});

describe("real app model resolver keeps retained aliases and compatible nodes", () => {
  const retainedPrefixes = REGISTRY.flatMap((entry) => [...new Set([entry.id, entry.alias, ...(entry.aliases || [])].filter(Boolean))].map((prefix) => [prefix, entry.id]));
  it.each(retainedPrefixes)("reserves retained prefix %s for %s over colliding custom nodes", async (prefix, provider) => {
    mocks.nodes.mockResolvedValue([makeNode("openai-compatible", prefix), makeNode("anthropic-compatible", prefix)]);
    expect(await getModelInfo(`${prefix}/vendor/model`)).toEqual({ provider, model: "vendor/model" });
    expect(mocks.nodes).not.toHaveBeenCalled();
  });

  it.each([
    ["openai-compatible", "xmtp"],
    ["anthropic-compatible", "xmtp"],
    ["openai-compatible", "xiaomi-tokenplan"],
    ["anthropic-compatible", "xiaomi-tokenplan"],
    ["openai-compatible", "normal-custom"],
    ["anthropic-compatible", "normal-custom"],
  ])("resolves dynamic %s prefix %s without removed-provider reservation", async (type, prefix) => {
    const node = makeNode(type, prefix);
    mocks.nodes.mockImplementation(async (filter) => filter?.type === type ? [node] : []);
    expect(await getModelInfo(`${prefix}/vendor/model`)).toEqual({ provider: node.id, model: "vendor/model" });
    expect(mocks.nodes).not.toHaveBeenCalledWith({ type: "custom-embedding" });
  });

  it.each(["xmtp", "xiaomi-tokenplan"])("does not rewrite removed local alias %s", (prefix) => {
    expect(parseModel(`${prefix}/model`)).toEqual({ provider: prefix, model: "model", providerAlias: prefix, isAlias: false });
  });

  it("does not resurrect deleted custom-embedding nodes for a chat request", async () => {
    const node = makeNode("custom-embedding", "legacyembed");
    mocks.nodes.mockImplementation(async (filter) => filter?.type === "custom-embedding" ? [node] : []);
    expect(await getModelInfo("legacyembed/model")).toEqual({ provider: "legacyembed", model: "model" });
    expect(mocks.nodes.mock.calls).toEqual([[{ type: "openai-compatible" }], [{ type: "anthropic-compatible" }]]);
  });

  it("preserves bare combo handling and configured model aliases", async () => {
    mocks.combo.mockResolvedValueOnce({ name: "my-combo", models: ["glm/model"] });
    expect(await getModelInfo("my-combo")).toEqual({ provider: null, model: "my-combo" });
    mocks.aliases.mockResolvedValue({ "my-model": "glm/vendor/model" });
    expect(await getModelInfo("my-model")).toEqual({ provider: "glm", model: "vendor/model" });
  });
});
