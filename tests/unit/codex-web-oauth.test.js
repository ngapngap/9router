import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), create: vi.fn(), session: vi.fn() }));
vi.mock("@/lib/auth/dashboardSession", () => ({ getDashboardAuthSession: mocks.session }));
vi.mock("@/lib/network/initOutboundProxy", () => ({ ensureOutboundProxyInitialized: async () => true }));
vi.mock("@/models", () => ({ createProviderConnection: mocks.create }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
import { GET, POST } from "../../src/app/api/oauth/[provider]/[action]/route.js";
import { POST as single } from "../../src/app/api/oauth/codex/import-token/route.js";
import { POST as bulk } from "../../src/app/api/oauth/codex/bulk-import/route.js";
import { generateCodeChallenge } from "../../src/lib/oauth/utils/pkce.js";

const options = action => ({ params: Promise.resolve({ provider: "codex", action }) });
const request = (action, token, body, origin = "https://router.test") => new Request(`https://router.test/api/oauth/codex/${action}`, {
  ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  headers: { origin, ...(token ? { cookie: `auth_token=${token}` } : {}) },
});
async function begin(token = "owner") {
  const response = await GET(request("authorize", token), options("authorize"));
  expect(response.status).toBe(200);
  const { authUrl, redirectUri, ...secrets } = await response.json();
  expect(secrets).toEqual({});
  const url = new URL(authUrl);
  expect(url.origin).toBe("https://auth.openai.com");
  expect(redirectUri).toBe("http://localhost:1455/auth/callback");
  const callback = new URL(redirectUri);
  callback.searchParams.set("state", url.searchParams.get("state"));
  callback.searchParams.set("code", "private-code");
  return { callbackUrl: callback.href, challenge: url.searchParams.get("code_challenge") };
}
const exchange = (owner, callbackUrl) => POST(request("exchange", owner, { callbackUrl }), options("exchange"));
beforeEach(() => {
  vi.resetAllMocks(); vi.stubGlobal("fetch", mocks.fetch);
  mocks.session.mockImplementation(async token => token ? { authenticated: true, role: token === "viewer" ? "viewer" : "admin" } : null);
  mocks.fetch.mockResolvedValue(Response.json({ access_token: "private-access", refresh_token: "private-refresh" }));
  mocks.create.mockImplementation(async data => ({ id: "codex-1", ...data }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("uses server-held verifier and binds one-time state to the admin session", async () => {
  expect((await GET(request("authorize"), options("authorize"))).status).toBe(401);
  const { callbackUrl, challenge } = await begin();
  expect((await exchange("another-admin", callbackUrl)).status).toBe(400);
  expect((await exchange("owner", callbackUrl.replace("localhost:1455", "evil.test"))).status).toBe(400);
  expect((await exchange("owner", `${callbackUrl}&state=extra`)).status).toBe(400);
  expect(mocks.fetch).not.toHaveBeenCalled();
  const first = await exchange("owner", callbackUrl);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ success: true, connection: { id: "codex-1", provider: "codex", email: null, displayName: null } });
  expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith("https://auth.openai.com/oauth/token", expect.objectContaining({ redirect: "error" }));
  const tokenForm = mocks.fetch.mock.calls[0][1].body;
  expect(generateCodeChallenge(tokenForm.get("code_verifier"))).toBe(challenge);
  expect(tokenForm.get("code")).toBe("private-code");
  expect((await exchange("owner", callbackUrl)).status).toBe(400);
  expect(mocks.create).toHaveBeenCalledTimes(1);
});

it("invalidates state at TTL and on a failed exchange without leaking upstream errors", async () => {
  vi.useFakeTimers();
  const expired = await begin();
  vi.setSystemTime(Date.now() + 10 * 60_000);
  expect((await exchange("owner", expired.callbackUrl)).status).toBe(400);
  expect(mocks.fetch).not.toHaveBeenCalled();
  const fresh = await begin();
  mocks.fetch.mockResolvedValueOnce(new Response("private upstream error", { status: 403 }));
  const failed = await exchange("owner", fresh.callbackUrl);
  expect(failed.status).toBe(502);
  expect(await failed.text()).not.toContain("private upstream");
  expect((await exchange("owner", fresh.callbackUrl)).status).toBe(400);
  expect(mocks.create).not.toHaveBeenCalled();
});

it("authenticates imports, disallows cross-origin writes, and allowlists persisted fields", async () => {
  expect((await single(request("import-token", "viewer", { accessToken: "private" }))).status).toBe(401);
  expect((await single(request("import-token", "owner", { accessToken: "private" }, "https://evil.test"))).status).toBe(401);
  expect((await single(request("import-token", "owner", { accessToken: "bad token" }))).status).toBe(400);
  expect(mocks.create).not.toHaveBeenCalled();
  const response = await bulk(request("bulk-import", "owner", { accounts: [{
    provider: "evil", accessToken: "private-access", refreshToken: "private-refresh", providerSpecificData: { baseUrl: "https://evil.test" },
  }, { accessToken: {} }] }));
  expect(await response.json()).toMatchObject({ success: 1, failed: 1 });
  expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: "codex", authType: "oauth", providerSpecificData: { authMethod: "oauth" } }));
  const imported = await single(request("import-token", "owner", { accessToken: "private-access", refreshToken: "ignore-this" }));
  expect(await imported.json()).toEqual({ success: true, connection: { id: "codex-1" } });
  expect(mocks.create).toHaveBeenLastCalledWith(expect.objectContaining({ authType: "access_token", refreshToken: undefined }));
});
