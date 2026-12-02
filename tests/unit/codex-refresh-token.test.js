import { afterEach, expect, it, vi } from "vitest";
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/utils/debugLog.js", () => ({ dbg: vi.fn() }));
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("keeps the same strict proxy options all the way through credential rotation", async () => {
  const direct = vi.fn(() => { throw new Error("Unexpected direct fetch"); });
  vi.stubGlobal("fetch", direct);
  proxyAwareFetch.mockResolvedValueOnce(Response.json({ access_token: "test-new", refresh_token: "test-rotated", expires_in: 3600 }));
  const route = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.invalid:8080", strictProxy: true };
  const result = await new CodexExecutor().refreshCredentials({ refreshToken: "test-initial", connectionId: "account-test" }, null, route);
  expect(result).toMatchObject({ accessToken: "test-new", refreshToken: "test-rotated", expiresIn: 3600 });
  expect(proxyAwareFetch).toHaveBeenCalledExactlyOnceWith("https://auth.openai.com/oauth/token", expect.objectContaining({ method: "POST" }), route);
  expect(proxyAwareFetch.mock.calls[0][2]).toBe(route);
  expect(direct).not.toHaveBeenCalled();
});
