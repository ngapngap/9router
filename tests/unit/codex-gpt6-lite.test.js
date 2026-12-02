import { afterEach, expect, it, vi } from "vitest";
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

const credentials = { connectionId: "fixture", accessToken: "fixture-token" };
afterEach(() => vi.resetAllMocks());

it.each(["gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"])("uses regular Responses wire and supported effort for %s", async model => {
  proxyAwareFetch.mockResolvedValueOnce(Response.json({ mock: true }));
  const body = { model, input: "hello", reasoning: { effort: "ultra", context: "all_turns" } };
  const { headers, transformedBody } = await new CodexExecutor().execute({ model, body, stream: true, credentials });
  expect(getThinkingLevels("codex", model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(headers).not.toHaveProperty("x-openai-internal-codex-responses-lite");
  expect(headers).not.toHaveProperty("originator");
  expect(headers).not.toHaveProperty("version");
  expect(headers).not.toHaveProperty("User-Agent");
  expect(transformedBody.reasoning).toEqual({ effort: "max", summary: "auto" });
  expect(transformedBody.input[0]).toMatchObject({ role: "user" });
});

it("converts inbound Lite tool statements into ordinary Responses without duplicate tools", async () => {
  proxyAwareFetch.mockResolvedValueOnce(Response.json({ mock: true }));
  const model = "gpt-6-luna";
  const hosted = { type: "web_search" };
  const body = { input: [
    { type: "additional_tools", role: "developer", tools: [hosted, { type: "function", name: "fixture", parameters: { type: "object", properties: {} } }] },
    { type: "message", role: "developer", content: [{ type: "input_text", text: "Retain these instructions" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  ], tools: [hosted] };
  const { transformedBody } = await new CodexExecutor().execute({ model, body, stream: true, credentials });
  expect(transformedBody.tools.map(tool => tool.type)).toEqual(["web_search", "function"]);
  expect(transformedBody.input).toEqual(body.input.slice(1));
});

it("keeps configured pricing independent of transport", () => {
  expect(getPricingForModel("codex", "gpt-6.1-terra")).toMatchObject({ input: 1, cached: 0.05, output: 5 });
});
