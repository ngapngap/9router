// Regression for #3905: type:"custom" defaulting is an explicit gateway quirk,
// not a property of the Claude client format. Test descriptors keep this shared
// behavior covered without requiring a retired provider in the slim registry.
import { describe, it, expect } from "vitest";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { shouldDefaultClaudeToolType } from "../../open-sse/translator/concerns/toolCall.js";

const tools = [{ name: "get_weather", description: "weather", input_schema: { type: "object" } }];
const descriptors = {
  "typed-gateway": { quirks: { requireClaudeToolType: true } },
  "legacy-gateway": { quirks: { requireClaudeToolType: false } },
  "plain-gateway": {},
};

describe("Claude tool `type` defaulting is provider-scoped (#3905)", () => {
  it("runs only for a descriptor explicitly declaring requireClaudeToolType", () => {
    expect(shouldDefaultClaudeToolType("typed-gateway", FORMATS.CLAUDE, tools, descriptors)).toBe(true);
    for (const id of ["legacy-gateway", "plain-gateway", "unknown-gateway"]) {
      expect(shouldDefaultClaudeToolType(id, FORMATS.CLAUDE, tools, descriptors)).toBe(false);
    }
  });

  it("never applies outside Claude-format requests or without tools", () => {
    expect(shouldDefaultClaudeToolType("typed-gateway", FORMATS.OPENAI, tools, descriptors)).toBe(false);
    for (const missing of [undefined, null, {}]) {
      expect(shouldDefaultClaudeToolType("typed-gateway", FORMATS.CLAUDE, missing, descriptors)).toBe(false);
    }
  });

  it("does not default tool types for retained Claude-compatible gateways without the quirk", () => {
    for (const id of ["glm", "kimi"]) {
      expect(PROVIDERS[id]).toBeDefined();
      expect(PROVIDERS[id].quirks?.requireClaudeToolType).toBeUndefined();
      expect(shouldDefaultClaudeToolType(id, FORMATS.CLAUDE, tools, PROVIDERS)).toBe(false);
    }
  });
});
