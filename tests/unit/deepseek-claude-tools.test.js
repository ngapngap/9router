/**
 * Regression test: prepareClaudeRequest() must strip client-defined `custom`
 * tools when forwarding to a provider whose Anthropic-compatible endpoint
 * does not accept them (DeepSeek — accepts only web_search_*).
 *
 * Background:
 *   When Claude Code talks to a DeepSeek route via /v1/messages, 9router
 *   forwards the request body as Claude-format to
 *   https://api.deepseek.com/anthropic/v1/messages. MCP / function tools
 *   arrive with `type: "custom"`. DeepSeek rejects them with HTTP 400
 *   "tools[0]: unknown variant `custom`, expected `web_search_20250305`
 *   or `web_search_20260209`". The previous generic filter dropped them
 *   but also stripped the web_search_* tools that DeepSeek actually
 *   accepts. DeepSeek now exposes a `quirks.claudeSupportedToolTypes`
 *   whitelist and prepareClaudeRequest honours it.
 */

import { describe, it, expect, vi } from "vitest";

// The whitelist is a generic gateway contract; keep it covered by an explicit
// test descriptor rather than restoring a retired provider transport.
vi.mock("../../open-sse/providers/index.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PROVIDERS: {
      ...actual.PROVIDERS,
      "test-whitelist-gateway": {
        quirks: { claudeSupportedToolTypes: ["web_search_20250305", "web_search_20260209"] },
      },
    },
  };
});
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";

function makeBody(tools) {
  return {
    model: "deepseek-v4-pro",
    max_tokens: 1024,
    messages: [{ role: "user", content: "hello" }],
    tools,
  };
}

describe("prepareClaudeRequest — explicit whitelist gateway", () => {
  it("declares the supportedTypes quirk on the provider transport", () => {
    expect(PROVIDERS["test-whitelist-gateway"]).toBeDefined();
    expect(PROVIDERS["test-whitelist-gateway"].quirks).toBeDefined();
    expect(PROVIDERS["test-whitelist-gateway"].quirks.claudeSupportedToolTypes).toEqual([
      "web_search_20250305",
      "web_search_20260209",
    ]);
  });

  it("strips MCP / custom tools (the regression) before forwarding", () => {
    const body = makeBody([
      { type: "custom", name: "Bash", input_schema: { type: "object" } },
      { type: "custom", name: "Read", input_schema: { type: "object" } },
      { type: "custom", name: "Glob", input_schema: { type: "object" } },
    ]);

    const out = prepareClaudeRequest(body, "test-whitelist-gateway");

    expect(out.tools).toBeUndefined();
    expect(out.tool_choice).toBeUndefined();
  });

  it("keeps web_search_20250305 and web_search_20260209", () => {
    const out = prepareClaudeRequest(
      makeBody([
        { type: "web_search_20250305", name: "web_search" },
        { type: "web_search_20260209", name: "web_search" },
      ]),
      "test-whitelist-gateway"
    );

    expect(Array.isArray(out.tools)).toBe(true);
    expect(out.tools).toHaveLength(2);
    const types = out.tools.map(t => t.type).sort();
    expect(types).toEqual(["web_search_20250305", "web_search_20260209"]);
  });

  it("preserves the `type` field on web_search_* tools (DeepSeek requires it)", () => {
    // The .map below the filter must NOT strip `type` when the provider
    // declared a whitelist — DeepSeek would reject a tool object missing
    // its discriminator field with the same unknown-variant error.
    const out = prepareClaudeRequest(
      makeBody([{ type: "web_search_20250305", name: "web_search" }]),
      "test-whitelist-gateway"
    );

    expect(out.tools[0].type).toBe("web_search_20250305");
    expect(out.tools[0].name).toBe("web_search");
  });

  it("drops `custom` but keeps `web_search_*` when both are present", () => {
    const out = prepareClaudeRequest(
      makeBody([
        { type: "custom", name: "Bash", input_schema: { type: "object" } },
        { type: "web_search_20250305", name: "web_search" },
      ]),
      "test-whitelist-gateway"
    );

    expect(Array.isArray(out.tools)).toBe(true);
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0].type).toBe("web_search_20250305");
    expect(out.tools[0].name).toBe("web_search");
  });

  it("survives when body has no tools", () => {
    const out = prepareClaudeRequest(makeBody(undefined), "test-whitelist-gateway");
    expect(out.tools).toBeUndefined();
  });

  it("rejects future / unknown tool types instead of forwarding them", () => {
    const out = prepareClaudeRequest(
      makeBody([{ type: "future_tool_2099", name: "x" }]),
      "test-whitelist-gateway"
    );
    expect(out.tools).toBeUndefined();
  });
});

describe("prepareClaudeRequest — backward compat: providers without the quirk", () => {
  // Pick any non-Claude provider that has a Claude-format transport and has
  // NOT been migrated to the new quirk. This protects GLM / Kimi / future
  // Anthropic-compatible providers from unintended changes.
  it("keeps prior behaviour (drop custom + web_search_*, normalize no-type tools)", () => {
    const providerId = "kimi";
    expect(PROVIDERS[providerId]).toBeDefined();
    expect(PROVIDERS[providerId].transports.some(t => t.format === "claude")).toBe(true);
    expect(PROVIDERS[providerId].quirks?.claudeSupportedToolTypes).toBeUndefined();

    const out = prepareClaudeRequest(
      makeBody([
        { type: "custom", name: "Bash", input_schema: { type: "object" } },
        { type: "web_search_20250305", name: "web_search" },
        { name: "no_type_tool", input_schema: { type: "object" } },
      ]),
      providerId
    );

    expect(out.tools).toHaveLength(1);
    expect(out.tools[0].name).toBe("no_type_tool");
    expect(out.tools[0].type).toBeUndefined();
  });
});