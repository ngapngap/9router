import { describe, expect, it } from "vitest";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

// Shared model-family capabilities also apply to retained aggregators and custom
// gateways; first-party provider presence is not needed to exercise this table.
const caps = (id, provider) => getCapabilitiesForModel(provider, id);

describe("Grok 4.7 context window", () => {
  it.each(["openrouter", "opencode-go", "kilocode", "test-custom-gateway"])("advertises 500k via %s", (provider) => {
    expect(caps("grok-4.7", provider).contextWindow).toBe(500000);
  });

  it("keeps the full Grok 4 feature set: vision, reasoning, search and tools", () => {
    expect(caps("grok-4.7", "openrouter")).toMatchObject({
      vision: true, reasoning: true, search: true, tools: true, thinkingFormat: "openai", maxOutput: 500000,
    });
  });

  it("matches variant ids too", () => {
    expect(caps("grok-4.7-build-fast", "openrouter").contextWindow).toBe(500000);
  });

  it("leaves the older catch-all alone", () => {
    expect(caps("grok-4", "test-custom-gateway").contextWindow).toBe(256000);
    expect(caps("grok-4.6", "test-custom-gateway").contextWindow).toBe(500000);
  });
});
