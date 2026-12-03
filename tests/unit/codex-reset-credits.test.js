import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ get: vi.fn(), proxy: vi.fn(), ready: vi.fn(), fetch: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/auth/dashboardSession", () => ({ getDashboardAuthSession: async token => token === "admin" ? { authenticated: true } : null }));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: mocks.get }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.proxy }));
vi.mock("@/lib/network/initOutboundProxy", () => ({ ensureOutboundProxyInitialized: mocks.ready }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));
vi.mock("../../src/app/api/usage/[connectionId]/route.js", () => ({ refreshAndUpdateCredentials: mocks.refresh }));
import { GET, POST } from "../../src/app/api/usage/[connectionId]/codex-reset-credits/route.js";
const params = { params: Promise.resolve({ connectionId: "c" }) };
const req = token => new Request("https://router.test/api/usage/c/codex-reset-credits", { headers: { cookie: `auth_token=${token}` } });
const route = { strictProxy: true, connectionProxyUrl: "http://proxy.invalid:8080" };
const account = { provider: "codex", authType: "oauth", refreshToken: "private-refresh", accessToken: "original", providerSpecificData: { chatgptAccountId: "account" } };
beforeEach(() => {
  vi.resetAllMocks(); mocks.ready.mockResolvedValue(true); mocks.proxy.mockResolvedValue(route);
  mocks.get.mockResolvedValue(account);
  mocks.refresh.mockImplementation(async (connection, force) => ({ connection: { ...connection, accessToken: force ? "rotated" : connection.accessToken } }));
});

it("rejects non-admin, non-Codex and unresolved routing before dialing", async () => {
  expect((await POST(req("viewer"), params)).status).toBe(401);
  expect(mocks.get).not.toHaveBeenCalled();
  mocks.get.mockResolvedValueOnce({ provider: "kiro" });
  expect((await GET(req("admin"), params)).status).toBe(404);
  mocks.proxy.mockResolvedValueOnce({ source: "error" });
  expect((await POST(req("admin"), params)).status).toBe(503);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it("keeps strict route and redemption ID on 401 retry, and redacts raw upstream body", async () => {
  mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ code: "reset", windows_reset: 2, raw: "private" }));
  expect(await (await POST(req("admin"), params)).json()).toEqual({ reset: true, windows_reset: 2 });
  expect(mocks.refresh).toHaveBeenLastCalledWith(account, true, route);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  const [[url, first, firstRoute], [, second, secondRoute]] = mocks.fetch.mock.calls;
  expect(url).toMatch(/\/rate-limit-reset-credits\/consume$/);
  expect(firstRoute).toBe(route);
  expect(secondRoute).toBe(route);
  expect(JSON.parse(first.body).redeem_request_id).toMatch(/^[a-f0-9-]{36}$/);
  expect(first.body).toBe(second.body);
  expect(second.headers).toMatchObject({ Authorization: "Bearer rotated", "ChatGPT-Account-ID": "account" });
});
