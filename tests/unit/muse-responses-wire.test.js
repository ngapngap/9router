/**
 * A Responses-only model must be reachable by an OpenAI-format client: the
 * selected transport must follow the translated body's wire format. Responses
 * reasoning uses nested reasoning.effort, not Chat's top-level reasoning_effort.
 * A synthetic registry and a capability-recognized fixture model exercise both
 * shared contracts without restoring the retired Muse integration.
 */
import { describe, expect, it, vi } from "vitest";

// Explicit test-only registry input preserves generic multi-transport selection
// coverage without depending on the retired Muse provider or a live endpoint.
vi.mock("../../open-sse/providers/registry/index.js", () => ({ default: [{
  id: "responses-wire-fixture", alias: "rwf", category: "apikey",
  transport: { format: "openai", baseUrl: "https://wire.example.test/v1/chat/completions" },
  transports: [
    { format: "openai", baseUrl: "https://wire.example.test/v1/chat/completions", thinkingFormat: "openai" },
    { format: "openai-responses", baseUrl: "https://wire.example.test/v1/responses", thinkingFormat: "openai-responses" },
  ],
  models: [{ id: "gpt-5.6-responses-fixture", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] }],
}] }));

import { getModelTargetFormat, getModelSupportedFormats, getModelUpstreamId, PROVIDER_ID_TO_ALIAS } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

// Mirrors the transport selection in open-sse/handlers/chatCore.js so the
// invariant (body wire === endpoint wire) can be asserted without the full
// handler harness.
function selectTransport(provider, model, sourceFormat) {
  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport;
  const targetFormat = useTransport?.format || modelTargetFormat || null;
  return { targetFormat, useTransport };
}

describe("Generic Responses wire routing", () => {
  it("routes an OpenAI client to the Responses transport, matching the translated body", () => {
    const { targetFormat, useTransport } = selectTransport("responses-wire-fixture", "gpt-5.6-responses-fixture(xhigh)", FORMATS.OPENAI);
    expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.format).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.baseUrl).toBe("https://wire.example.test/v1/responses");
  });

  it("keeps the upstream id after stripping only the thinking suffix", () => {
    expect(getModelTargetFormat("rwf", "gpt-5.6-responses-fixture(xhigh)")).toBe(FORMATS.OPENAI_RESPONSES);
    expect(getModelSupportedFormats("rwf", "gpt-5.6-responses-fixture(xhigh)")).toEqual([FORMATS.OPENAI_RESPONSES]);
    expect(getModelUpstreamId("rwf", "gpt-5.6-responses-fixture(xhigh)")).toBe("gpt-5.6-responses-fixture(xhigh)");
  });

  it("lets a native Responses client stay on the Responses transport", () => {
    const { targetFormat, useTransport } = selectTransport("responses-wire-fixture", "gpt-5.6-responses-fixture(xhigh)", FORMATS.OPENAI_RESPONSES);
    expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.baseUrl).toBe("https://wire.example.test/v1/responses");
  });
});

describe("Generic Responses thinking wire shape", () => {
  it("writes reasoning.effort (not top-level reasoning_effort) for the Responses wire", () => {
    const body = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "gpt-5.6-responses-fixture(xhigh)", body, "responses-wire-fixture", { mode: "level", level: "xhigh" });
    expect(body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("clamps max to xhigh for the Responses wire", () => {
    const body = { input: [] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "gpt-5.6-responses-fixture", body, "responses-wire-fixture", { mode: "level", level: "max" });
    expect(body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("keeps Chat Completions clients on the Chat wire (top-level reasoning_effort)", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    applyThinking(FORMATS.OPENAI, "gpt-5.6-responses-fixture", body, "responses-wire-fixture", { mode: "level", level: "high" });
    expect(body.reasoning_effort).toBe("high");
    expect(body.reasoning).toBeUndefined();
  });
});
