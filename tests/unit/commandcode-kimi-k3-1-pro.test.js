import { describe, expect, it } from "vitest";

import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import "../translator/registerAll.js";

const KIMI_K31_PRO = "moonshotai/Kimi-K3.1-Pro";

describe("Kimi K3.1 Pro shared model and CommandCode-format contracts", () => {
  it("keeps the retained Kimi model's canonical capabilities", () => {
    expect(getCapabilitiesForModel("kimi", "kimi-k3.1-pro")).toMatchObject({
      reasoning: true,
      thinkingFormat: "kimi",
      contextWindow: 1048576,
      maxOutput: 131072,
    });
  });

  it("prices a prefixed model-family name without a retired provider registry entry", () => {
    expect(getPricingForModel("openrouter", KIMI_K31_PRO)).toEqual({
      input: 3,
      output: 15,
      cached: 0.3,
      reasoning: 15,
      cache_creation: 3,
    });
  });

  it("preserves a custom model's exact casing in the shared CommandCode wire format", () => {
    const out = translateRequest(
      FORMATS.OPENAI,
      FORMATS.COMMANDCODE,
      KIMI_K31_PRO,
      { model: KIMI_K31_PRO, messages: [{ role: "user", content: "hi" }] },
      true,
      null,
      "test-custom-gateway",
    );
    expect(out.params.model).toBe(KIMI_K31_PRO);
    expect(out.params.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  });
});
