import { describe, expect, it, vi } from "vitest";

// build() is pure; do not load catalog persistence or configured DATA_DIR.
vi.mock("../../open-sse/providers/catalogOverride.js", () => ({
  applyCatalogProviderOverrides: vi.fn(),
}));

import { getCapabilitiesForModel, setCatalogSource } from "../../open-sse/providers/capabilities.js";
import { PROVIDER_ALIASES, build } from "../../src/lib/modelCatalog/sync.js";

// The gpt-6 family's API window is 1.05M. The pattern table published 272,000 for
// it — Kiro's own truncation, copied into the global glob — so every other
// provider's gpt-6 models were advertised at 3.9x under their real window, and a
// client reading context_length compacted (or refused) far too early.
const API_WINDOW = 1050000;
const LEGACY_GPT5_WINDOW = 400000;

describe("gpt-6 / gpt-5.4+ context windows", () => {
  it("reports the 1.05M API window for gpt-6 models on ordinary providers", () => {
    for (const [provider, model] of [
      ["github", "gpt-6-luna"],
      ["azure", "gpt-6-luna"],
      ["openai", "gpt-6-luna"],
      ["github", "gpt-6-sol"],
      ["openai", "gpt-6-astra"],
    ]) {
      expect(getCapabilitiesForModel(provider, model).contextWindow, `${provider}/${model}`).toBe(API_WINDOW);
    }
  });

  // These two gateways really do truncate below the API, and their numbers live in
  // PROVIDER_CAPABILITIES, which outranks the pattern. Correcting the pattern must
  // leave them alone — that split is the whole point of the layering.
  it("leaves the gateways that truncate lower on their own numbers", () => {
    expect(getCapabilitiesForModel("kiro", "gpt-5.6-luna").contextWindow).toBe(272000);
    expect(getCapabilitiesForModel("kiro", "gpt-5.6-luna-thinking-agentic").contextWindow).toBe(272000);
    expect(getCapabilitiesForModel("codex", "gpt-5.6-luna").contextWindow).toBe(272000);
    expect(getCapabilitiesForModel("codex", "gpt-5.6-sol").contextWindow).toBe(372000);
    expect(getCapabilitiesForModel("codex", "gpt-6-astra").contextWindow).toBe(272000);
  });

  it("keeps Devin CLI's seven GPT-5.4/5.5 variants at the gateway's 200k limit", () => {
    for (const model of [
      "gpt-5.4-high", "gpt-5.4-medium", "gpt-5.4-low",
      "gpt-5.5-xhigh", "gpt-5.5-high", "gpt-5.5-medium", "gpt-5.5-low",
    ]) {
      expect(getCapabilitiesForModel("devin-cli", model), model).toMatchObject({
        contextWindow: 200000,
        maxOutput: 128000,
        vision: true,
        reasoning: true,
        thinkingFormat: "openai",
      });
    }
    expect(getCapabilitiesForModel("dv", "gpt-5.5-high").contextWindow).toBe(200000);
    expect(getCapabilitiesForModel("devin", "gpt-5.5-high").contextWindow).toBe(200000);
  });

  // gpt-5.4 is where the 1.05M window starts and the mini/nano tiers are the
  // exception that stayed at 400k. Pattern resolution is first-match-wins, so this
  // is really a guard on the ORDER of the entries: move the tier patterns above
  // the mini/nano ones and both tiers silently report 1.05M.
  it("splits the 1.05M tiers from the 400k ones", () => {
    for (const model of [
      "gpt-5.4", "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-pro", "gpt-5.6", "gpt-5.6-luna", "gpt-5.6-terra",
    ]) {
      expect(getCapabilitiesForModel("openai", model).contextWindow, model).toBe(API_WINDOW);
    }
    for (const model of ["gpt-5.4-mini", "gpt-5.4-nano", "gpt-5", "gpt-5.1", "gpt-5.2", "gpt-5.3-codex"]) {
      expect(getCapabilitiesForModel("openai", model).contextWindow, model).toBe(LEGACY_GPT5_WINDOW);
    }
  });
});

// Retained Kimi uses a different models.dev id. Preserve alias/delta/refinement
// coverage without requiring the retired Copilot registry or persistence layer.
describe("models.dev sync reaches retained Kimi", () => {
  it("maps the local Kimi id onto the upstream moonshotai id", () => {
    expect(PROVIDER_ALIASES.kimi).toBe("moonshotai");
  });

  it("records an upstream output delta under the local provider id", () => {
    const upstream = {
      moonshotai: { models: { "kimi-k3.1-pro": { limit: { context: 1048576, output: 65536 } } } },
    };
    const entries = [{ provider: "kimi", model: "kimi-k3.1-pro", current: { contextWindow: 1048576, maxOutput: 131072 } }];
    expect(build(upstream, entries).providers.kimi).toEqual({ "kimi-k3.1-pro": { maxOutput: 65536 } });
  });

  it("applies provider-specific deltas even to an exact shared model id", () => {
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => provider === "kimi" && model === "kimi-k3.1-pro" ? { maxOutput: 65536 } : null,
    });
    try {
      expect(getCapabilitiesForModel("kimi", "kimi-k3.1-pro").maxOutput).toBe(65536);
      expect(getCapabilitiesForModel("openrouter", "kimi-k3.1-pro").maxOutput).toBe(131072);
    } finally {
      setCatalogSource(null);
    }
  });
});
