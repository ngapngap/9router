// Per-API-key access control: every /v1 handler type is wired to the gate, the
// gate runs before any credential lookup, and a restricted key calling an allowed
// combo keeps combo failover (real combo.js).
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "Main", models: ["glm/glm-5.3", "glm/glm-4.7"] },
  ],
  keys: {},
}));
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async (k) => fx.keys[k] || null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: (request) => {
    const a = request.headers.get("Authorization");
    return a?.startsWith("Bearer ") ? a.slice(7) : request.headers.get("x-api-key");
  },
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const modelsRoute = await import("../../src/app/api/v1/models/route.js");
const modelsKindRoute = await import("../../src/app/api/v1/models/[...model]/route.js");

const enc = new TextEncoder();
const sse = (frames) => new Response(new ReadableStream({
  start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const ROLE = `data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n`;
const CONTENT = (t) => `data: {"id":"x","choices":[{"index":0,"delta":{"content":"${t}"},"finish_reason":null}]}\n\n`;
const DONE = `data: [DONE]\n\n`;

const auth = (k) => (k ? { Authorization: `Bearer ${k}` } : {});
const post = (path, body, k, extra = {}) => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth(k), ...extra },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  fx.keys = {
    "sk-open": { id: "o", name: "open", isActive: true, access: { restricted: false, allow: [] } },
    "sk-combo": { id: "c", name: "combo", isActive: true, access: { restricted: true, allow: ["Main"] } },
    "sk-b": { id: "b", name: "b", isActive: true, access: { restricted: true, allow: ["glm/glm-4.7"] } },
    "sk-empty": { id: "e", name: "empty", isActive: true, access: { restricted: true, allow: [] } },
    "sk-media": {
      id: "m", name: "media", isActive: true,
      access: { restricted: true, allow: ["glm/glm-5.3"] },
    },
  };
  mocks.getProviderCredentials.mockResolvedValue(null);
  // glm-5.3 always fails upstream (500), so the combo succeeds by failing over to glm-4.7.
  mocks.handleChatCore.mockImplementation(async ({ modelInfo }) => (modelInfo.model === "glm-5.3"
    ? {
      success: false, status: 500, error: "upstream error",
      response: new Response(JSON.stringify({ error: { message: "upstream error" } }), { status: 500, headers: { "Content-Type": "application/json" } }),
    }
    : { success: true, response: sse([ROLE, CONTENT(`from-${modelInfo.model}`), DONE]) }));
});

const chat = (model, k) => handleChat(post("/v1/chat/completions", { model, stream: true, messages: [{ role: "user", content: "hi" }] }, k));

describe("chat (/v1/chat/completions, /v1/messages, /v1/responses all use handleChat)", () => {
  beforeEach(() => mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn", connectionName: "mock" }));

  it("unrestricted key reaches the provider for the combo and models", async () => {
    for (const m of ["Main", "glm/glm-4.7"]) {
      expect((await chat(m, "sk-open")).status).toBe(200);
    }
    expect((await chat("glm/glm-5.3", "sk-open")).status).toBe(500); // provider error, not a 403
  });
  it("restricted-to-combo key: combo 200, direct member and unlisted model 403 before any credential lookup", async () => {
    expect((await chat("Main", "sk-combo")).status).toBe(200);
    vi.clearAllMocks();
    for (const m of ["glm/glm-5.3", "glm/glm-4.7", "glm/glm-5.3-flash"]) {
      const r = await chat(m, "sk-combo");
      expect(r.status).toBe(403);
    }
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("restricted-to-model-B key: B 200; the combo containing B and model A are 403", async () => {
    expect((await chat("glm/glm-4.7", "sk-b")).status).toBe(200);
    vi.clearAllMocks();
    // Bypass check: per-member validation would skip model A and serve model B.
    expect((await chat("Main", "sk-b")).status).toBe(403);
    expect((await chat("glm/glm-5.3", "sk-b")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("empty-list key: 403 on everything", async () => {
    for (const m of ["Main", "glm/glm-5.3", "glm/glm-4.7"]) expect((await chat(m, "sk-empty")).status).toBe(403);
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });
  it("restricted key on an allowed combo still fails over from an erroring member to the next", async () => {
    const r = await chat("Main", "sk-combo");
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).toContain("from-glm-4.7");
    const tried = mocks.handleChatCore.mock.calls.map(([a]) => a.modelInfo.model);
    expect(tried).toEqual(["glm-5.3", "glm-4.7"]);
  });
});

// Chat handler under the "media" key: gate applies before any credential lookup.
const handlers = [
  ["chat", (m, k) => chat(m, k), "glm/glm-5.3", "glm/glm-4.7"],
];

describe.each(handlers)("%s handler is wired", (_name, call, allowed, denied) => {
  it("denies an unlisted model with 403 before any credential lookup", async () => {
    const r = await call(denied, "sk-media");
    expect(r.status).toBe(403);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });
  it("lets a listed model through to the credential lookup", async () => {
    const r = await call(allowed, "sk-media");
    expect(r.status).not.toBe(403);
    expect(mocks.getProviderCredentials).toHaveBeenCalled();
  });
  it("leaves an unrestricted key alone", async () => {
    const r = await call(denied, "sk-open");
    expect(r.status).not.toBe(403);
  });
  it("denies everything for the empty-list key", async () => {
    expect((await call(allowed, "sk-empty")).status).toBe(403);
  });
});

describe("/v1/models routes filter by key", () => {
  const list = async (k) => (await (await modelsRoute.GET(new Request("http://localhost/v1/models", { headers: auth(k) }))).json()).data.map((m) => m.id);

  it("unrestricted sees the full catalog; restricted keys see only their entries", async () => {
    const all = await list("sk-open");
    expect(all).toContain("Main");
    const someModel = all.find((id) => id.startsWith("glm/"));
    expect(someModel).toBeTruthy();
    fx.keys["sk-mix"] = { id: "x", name: "mix", isActive: true, access: { restricted: true, allow: ["Main", someModel.toUpperCase()] } };
    expect(await list("sk-mix")).toEqual(["Main", someModel]);
    expect(await list("sk-combo")).toEqual(["Main"]);
    expect(await list("sk-empty")).toEqual([]);
    expect(await list(null)).toEqual(all); // no key: unchanged (middleware governs remote access)
  });
  it("/v1/models/{kind} and single-model lookup are filtered too", async () => {
    const kind = async (k, path) => modelsKindRoute.GET(new Request(`http://localhost/v1/models/${path.join("/")}`, { headers: auth(k) }), { params: Promise.resolve({ model: path }) });
    const kindList = await (await kind("sk-open", ["image"])).json();
    expect(kindList.data).toEqual([]);
    expect((await (await kind("sk-empty", ["image"])).json()).data).toEqual([]);
    const all = (await (await modelsRoute.GET(new Request("http://localhost/v1/models"))).json()).data;
    const one = all.find((m) => m.owned_by !== "combo").id;
    expect((await kind("sk-open", one.split("/"))).status).toBe(200);
    expect((await kind("sk-empty", one.split("/"))).status).toBe(404);
  });
});
