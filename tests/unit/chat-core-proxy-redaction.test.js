import { expect, it, vi } from "vitest";

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    execute: vi.fn(async () => ({ response: new Response("{\"error\":\"mock\"}", { status: 503 }) })),
  }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

import { handleChatCore } from "../../open-sse/handlers/chatCore.js";

it.each([
  ["vercelRelayUrl", "vercel-relay", "https://mock-user:mock-password@relay.example.test/private?auth=mock-secret"],
  ["vercelRelayUrl", "vercel-relay", "broken://mock-user:mock-password@[/?auth=mock-secret"],
  ["connectionProxyUrl", "url", "socks5://mock-user:mock-password@proxy.example.test:1080/private?auth=mock-secret"],
  ["connectionProxyUrl", "url", "broken://mock-user:mock-password@[/?auth=mock-secret"],
])("redacts %s even when the value is not a valid URL", async (field, label, rawUrl) => {
  const log = { info: vi.fn() };
  await handleChatCore({
    body: { model: "zai_glm-5.3-flash", messages: [{ role: "user", content: "hi" }] },
    modelInfo: { provider: "autoclaw", model: "zai_glm-5.3-flash" },
    credentials: { connectionId: "mock-connection", providerSpecificData: { connectionProxyEnabled: true, [field]: rawUrl } },
    connectionId: "mock-connection",
    log,
  });
  expect(log.info).toHaveBeenCalledWith("PROXY", expect.stringContaining(`${label}=[redacted]`));
  expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/mock-user|mock-password|mock-secret/);
});
