import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

describe("shared provider invariants", () => {
  it("keeps every registry id unique", () => {
    const ids = REGISTRY.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("resolves Kimi model capabilities through the shared catalog", () => {
    expect(getCapabilitiesForModel("kimi", "kimi-k3")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "kimi",
    });
  });

  it("does not invent capabilities for an uncatalogued model", () => {
    const caps = getCapabilitiesForModel("kimi", "some-unknown-model-x");
    expect(caps.vision).toBe(false);
    expect(caps.reasoning).toBe(false);
    expect(caps.thinkingFormat).toBeNull();
  });
});
