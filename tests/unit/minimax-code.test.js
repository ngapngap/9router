// The MiniMax registry, executor and OAuth modules are retired in slim.
// Keep the existing capability-table and shared thinking normalization coverage;
// none of these tests imports the removed provider integration.
import { describe, expect, it } from "vitest";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

describe("minimax-code capabilities + thinking levels", () => {
  it("M3.1-Flash-Preview is forced-adaptive with the five efforts and vision", () => {
    const caps = getCapabilitiesForModel("minimax-code", "MiniMax-M3.1-Flash-Preview");
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("claude-adaptive");
    expect(caps.thinkingCanDisable).toBe(false);
    expect(caps.vision).toBe(true);
    expect(getThinkingLevels("minimax-code", "MiniMax-M3.1-Flash-Preview")).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });

  it("M3 is switchable (none allowed), M2.7 pair cannot disable", () => {
    expect(getThinkingLevels("minimax-code", "MiniMax-M3")).toEqual(["none", "high"]);
    expect(getCapabilitiesForModel("minimax-code", "MiniMax-M2.7").thinkingCanDisable).toBe(false);
    expect(getThinkingLevels("minimax-code", "MiniMax-M2.7")).not.toContain("none");
  });

  it("global provider shares the capability table", () => {
    expect(getCapabilitiesForModel("minimax-code-global", "MiniMax-M3.1-Flash-Preview").thinkingFormat).toBe("claude-adaptive");
  });
});

describe("minimax-code thinking → wire body (claude-adaptive)", () => {
  it("maps an effort level to the permanent-adaptive wire shape (effort only)", () => {
    // M3.1 cannot disable thinking (like Fable 5.1): the claude-adaptive branch
    // drops the thinking object and sends output_config.effort alone — the
    // same shape MiniMax Code's own client puts on the wire.
    const body = { model: "MiniMax-M3.1-Flash-Preview", messages: [] };
    applyThinking("claude", "MiniMax-M3.1-Flash-Preview(xhigh)", body, "minimax-code");
    expect(body.thinking).toBeUndefined();
    expect(body.output_config.effort).toBe("xhigh");
  });

  it("keeps an advertised level verbatim (xhigh is in M3.1's efforts)", () => {
    const body = { model: "MiniMax-M3.1-Flash-Preview", messages: [] };
    applyThinking("claude", "MiniMax-M3.1-Flash-Preview(xhigh)", body, "minimax-code");
    expect(body.output_config.effort).toBe("xhigh");
  });

  it("maps none on a switchable model to disabled thinking without effort", () => {
    const body = { model: "MiniMax-M3", messages: [] };
    applyThinking("claude", "MiniMax-M3(none)", body, "minimax-code");
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.output_config).toBeUndefined();
  });

  it("a switchable model's effort keeps the adaptive switch on the wire", () => {
    // canDisable → thinking {type:"adaptive"} rides along with effort
    const body = { model: "MiniMax-M3", messages: [] };
    applyThinking("claude", "MiniMax-M3(high)", body, "minimax-code");
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config.effort).toBe("high");
  });
});
