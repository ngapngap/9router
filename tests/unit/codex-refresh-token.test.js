import { describe, afterEach, expect, it, vi } from "vitest";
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

describe("getRefreshLeadMs (retained early-refresh config)", () => {
  it("returns the Kimi lead time for canonical and legacy provider IDs", async () => {
    const { getRefreshLeadMs } = await import("../../open-sse/services/tokenRefresh.js");

    expect(getRefreshLeadMs("kimi")).toBe(5 * 60 * 1000);
    expect(getRefreshLeadMs("kimi-coding")).toBe(5 * 60 * 1000);
  });

  it("falls back to the default buffer for unknown and non-OAuth providers", async () => {
    const { getRefreshLeadMs, TOKEN_EXPIRY_BUFFER_MS } = await import("../../open-sse/services/tokenRefresh.js");

    expect(getRefreshLeadMs("unknown-provider")).toBe(TOKEN_EXPIRY_BUFFER_MS);
    expect(getRefreshLeadMs("ollama")).toBe(TOKEN_EXPIRY_BUFFER_MS);
  });
});

it("shares the rotated credential across simultaneous callers", async () => {
  const { getAccessToken } = await import("../../open-sse/services/tokenRefresh.js");
  const creds = { connectionId: "parallel", refreshToken: "test-parallel" };
  const proxy = { strictProxy: true };
  proxyAwareFetch.mockResolvedValueOnce(Response.json({ access_token: "test-new", refresh_token: "test-rotated" }));
  const results = await Promise.all([getAccessToken("codex", creds, null, proxy), new CodexExecutor().refreshCredentials(creds, null, proxy)]);
  expect(results.every(result => result.refreshToken === "test-rotated")).toBe(true);
  expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  expect(proxyAwareFetch.mock.calls[0][1].body.get("grant_type")).toBe("refresh_token");
});
