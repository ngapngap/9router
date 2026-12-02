import { expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { getExecutor } from "../../open-sse/executors/index.js";

const json = (status, value) => Response.json(value, { status });
const request = (connectionId, log) => handleChatCore({
  body: { model: "zai_glm-5.3-flash", messages: [{ role: "user", content: "hi" }] },
  modelInfo: { provider: "autoclaw", model: "zai_glm-5.3-flash" },
  credentials: { connectionId, accessToken: `mock-${connectionId}` },
  connectionId,
  log,
});

it("refreshes B's 401 exactly once even when concurrent account A is queued", async () => {
  const executor = getExecutor("autoclaw");
  const refresh = vi.spyOn(executor, "refreshCredentials").mockResolvedValue({ accessToken: "mock-B-renewed" });
  let readyA, releaseA, readyB, releaseB;
  const aStarted = new Promise((resolve) => { readyA = resolve; });
  const aResponse = new Promise((resolve) => { releaseA = resolve; });
  const bStarted = new Promise((resolve) => { readyB = resolve; });
  const bResponse = new Promise((resolve) => { releaseB = resolve; });
  const fetchMock = vi.mocked(proxyAwareFetch);
  fetchMock.mockReset();
  fetchMock.mockImplementationOnce(() => { readyA(); return aResponse; });
  fetchMock.mockImplementationOnce(() => { readyB(); return bResponse; });
  fetchMock.mockResolvedValueOnce(new Response(
    'data: {"id":"mock","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "Content-Type": "text/event-stream" } },
  ));

  try {
    const a = request("A");
    await aStarted;
    const b = request("B");
    await bStarted;
    releaseA(new Response('event:zwork_queue\ndata:{"status":"queueing"}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    }));
    expect((await a).status).toBe(429);
    expect(refresh).not.toHaveBeenCalled();
    releaseB(json(401, { error: { message: "invalid token" } }));
    expect((await b).success).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0][0].connectionId).toBe("B");
  } finally {
    releaseB(json(401, { error: { message: "invalid token" } }));
    refresh.mockRestore();
  }
});

it("does not refresh a pay-view 403 on the current attempt", async () => {
  const refresh = vi.spyOn(getExecutor("autoclaw"), "refreshCredentials");
  vi.mocked(proxyAwareFetch).mockReset().mockResolvedValueOnce(json(403, { code: 810001, action: { kind: "pay-view" } }));
  try {
    expect((await request("pay-view")).status).toBe(429);
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    refresh.mockRestore();
  }
});
