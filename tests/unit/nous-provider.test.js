import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

describe("shared provider invariants", () => {
  it("keeps every registry id unique", () => {
    const ids = REGISTRY.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("applies retained Kimi reasoning controls in the provider-native format", () => {
    const body = {
      model: "kimi-k3",
      messages: [{ role: "user", content: "reason about this" }],
      reasoning_effort: "high",
    };
    applyThinking("openai", "kimi-k3", body, "kimi");
    expect(body.reasoning_effort).toBe("high");
  });
});
