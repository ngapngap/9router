import { expect, it, vi } from "vitest";

vi.mock("../../src/lib/db/driver.js", () => ({
  getAdapter: async () => ({ all: () => [] }),
}));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("@/lib/usageDb.js", async () => {
  const { trackPendingRequest } = await import("../../src/lib/db/repos/usageRepo.js");
  return {
    trackPendingRequest,
    appendRequestLog: vi.fn(async () => {}),
    saveRequestDetail: vi.fn(async () => {}),
    saveRequestUsage: vi.fn(async () => {}),
  };
});

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { getActiveRequests, trackPendingRequest } from "../../src/lib/db/repos/usageRepo.js";

const model = "zai_glm-5.3-flash";
const provider = "autoclaw";
const connectionId = "mock-connection";
const count = async () => (await getActiveRequests()).activeRequests[0]?.count ?? 0;

it("makes duplicate starts/ends and mismatched or unknown ends harmless to siblings", async () => {
  vi.useFakeTimers();
  try {
    trackPendingRequest("a", model, provider, connectionId, true);
    trackPendingRequest("a", model, provider, connectionId, true);
    expect(await count()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    trackPendingRequest("b", model, provider, connectionId, true);
    trackPendingRequest("not-started", model, provider, connectionId, false, true);
    trackPendingRequest("a", model, provider, "wrong-account", false);
    expect(await count()).toBe(2);
    await vi.advanceTimersByTimeAsync(50_000); // only A expires
    trackPendingRequest("a", model, provider, connectionId, false);
    expect(await count()).toBe(1);
    trackPendingRequest("b", model, provider, connectionId, false);
    trackPendingRequest("b", model, provider, connectionId, false);
    expect(await count()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("cancels near EOF without decrementing another stream on the same account and model", async () => {
  const encoder = new TextEncoder();
  let upstreamA, upstreamB;
  const response = (capture) => new Response(new ReadableStream({
    start(controller) {
      capture(controller);
      controller.enqueue(encoder.encode('data: {"id":"mock","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'));
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
  vi.mocked(proxyAwareFetch).mockReset()
    .mockResolvedValueOnce(response((controller) => { upstreamA = controller; }))
    .mockResolvedValueOnce(response((controller) => { upstreamB = controller; }));
  const request = () => handleChatCore({
    body: { model, stream: true, messages: [{ role: "user", content: "hi" }] },
    modelInfo: { provider, model }, connectionId,
    credentials: { connectionId, accessToken: "mock-token" },
  });
  const a = (await request()).response.body.getReader();
  const b = (await request()).response.body.getReader();
  expect(await count()).toBe(2);
  expect((await a.read()).done).toBe(false);
  expect((await b.read()).done).toBe(false);
  const finish = encoder.encode('data: {"id":"mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  upstreamA.enqueue(finish);
  upstreamA.close();
  await a.cancel("mock client close racing EOF");
  expect(await count()).toBe(1);
  upstreamB.enqueue(finish);
  upstreamB.close();
  while (!(await b.read()).done) { /* Consume through normal completion. */ }
  expect(await count()).toBe(0);
});
