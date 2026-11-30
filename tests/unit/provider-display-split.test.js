// Display metadata merges into provider cards without moving wire config into the UI.
import { describe, it, expect } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";

const DISPLAY_FIELDS = ["name", "icon", "color"];
const RETIRED_KINDS = ["image", "imageGen", "embedding", "tts", "stt", "music", "video", "webSearch", "webFetch", "systemone"];
const RETIRED_CONFIGS = [
  "imageConfig", "imageGenConfig", "embeddingConfig", "embeddingsConfig", "ttsConfig", "sttConfig",
  "musicConfig", "videoConfig", "searchConfig", "searchViaChat", "webFetchConfig", "systemoneConfig",
];

describe("provider display split (E1)", () => {
  it("preserves Kiro display, transport and aliases in their respective layers", async () => {
    const { AI_PROVIDERS, ALIAS_TO_ID, resolveProviderId, getProviderAlias } = await import("../../src/shared/constants/providers.js");
    expect(AI_PROVIDERS.kiro).toMatchObject({
      name: "Kiro AI", icon: "psychology_alt", color: "#FF6B35", id: "kiro", alias: "kr",
    });
    expect(PROVIDERS.kiro).toMatchObject({
      baseUrl: "https://runtime.us-east-1.kiro.dev/generateAssistantResponse",
      format: "kiro",
      headers: { Accept: "application/vnd.amazon.eventstream" },
    });
    expect(ALIAS_TO_ID.kr).toBe("kiro");
    expect(resolveProviderId("kr")).toBe("kiro");
    expect(getProviderAlias("kiro")).toBe("kr");
  });

  it("sources retained provider display fields from providersDisplay.js", async () => {
    const { PROVIDER_DISPLAY } = await import("../../src/shared/constants/providersDisplay.js");
    const { AI_PROVIDERS } = await import("../../src/shared/constants/providers.js");
    for (const id of ["kiro", "ollama"]) {
      for (const field of DISPLAY_FIELDS) expect(PROVIDER_DISPLAY[id][field]).toBe(AI_PROVIDERS[id][field]);
    }
  });

  it("lists retained LLM providers without retired service kinds or configs", async () => {
    const { AI_PROVIDERS, getProvidersByKind } = await import("../../src/shared/constants/providers.js");
    const llmProviders = getProvidersByKind("llm");
    expect(llmProviders.map(({ id }) => id)).toEqual(expect.arrayContaining(["kiro", "ollama", "workbuddy", "workbuddy-ai"]));
    expect(llmProviders.map(({ id }) => id).sort()).toEqual(
      Object.values(AI_PROVIDERS).filter(({ hidden }) => !hidden).map(({ id }) => id).sort(),
    );
    for (const kind of RETIRED_KINDS) expect(getProvidersByKind(kind), `${kind} is retired`).toEqual([]);
    for (const entry of REGISTRY) {
      expect((entry.serviceKinds || []).filter((kind) => kind !== "llm"), `${entry.id} non-LLM services`).toEqual([]);
      expect((entry.models || []).every((model) => !model.kind || model.kind === "llm"), `${entry.id} model kinds`).toBe(true);
      for (const config of RETIRED_CONFIGS) {
        expect(entry, `${entry.id}.${config}`).not.toHaveProperty(config);
        expect(entry.transport || {}, `${entry.id}.transport.${config}`).not.toHaveProperty(config);
        expect(AI_PROVIDERS[entry.id] || {}, `${entry.id} card.${config}`).not.toHaveProperty(config);
      }
    }
    expect(AI_PROVIDERS.gemini).toBeUndefined();
    expect(AI_PROVIDERS["cloudflare-ai"]).toBeUndefined();
  });

  it("keeps Ollama's LLM transport and API-key authentication on its free-tier card", async () => {
    const { AI_PROVIDERS, FREE_TIER_PROVIDERS } = await import("../../src/shared/constants/providers.js");
    expect(FREE_TIER_PROVIDERS.ollama).toBe(AI_PROVIDERS.ollama);
    expect(FREE_TIER_PROVIDERS.ollama).toMatchObject({
      id: "ollama", alias: "ollama", name: "Ollama Cloud", icon: "cloud",
      authType: "apikey", authModes: ["apikey"],
    });
    expect(PROVIDERS.ollama).toMatchObject({
      baseUrl: "https://ollama.com/api/chat",
      validateUrl: "https://ollama.com/api/tags",
      format: "ollama",
    });
  });
});
