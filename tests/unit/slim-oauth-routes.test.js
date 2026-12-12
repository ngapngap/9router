import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ device: vi.fn(), poll: vi.fn(), create: vi.fn(), pasted: vi.fn(), exchange: vi.fn(), refresh: vi.fn(), profile: vi.fn(), cache: vi.fn() }));
vi.mock("next/server", () => ({ NextResponse: { json: (body, init = {}) => new Response(JSON.stringify(body), { ...init, headers: { "Content-Type": "application/json", ...init.headers } }) } }));
vi.mock("@/lib/auth/dashboardSession", () => ({ getDashboardAuthSession: async () => null }));
vi.mock("@/models", () => ({ createProviderConnection: mocks.create }));
vi.mock("@/lib/oauth/providers", () => ({ getProviderNames: () => ["autoclaw", "glm", "workbuddy", "workbuddy-ai", "kiro", "kimi", "kilocode"], requestDeviceCode: mocks.device, pollForToken: mocks.poll, validatePastedAutoClawToken: mocks.pasted }));
vi.mock("@/lib/oauth/services/kiro", () => ({ KiroService: class { buildSocialLoginUrl(provider, challenge, state) { return `https://prod.us-east-1.auth.desktop.kiro.dev/login?provider=${provider}&state=${state}`; } exchangeSocialCode(...args) { return mocks.exchange(...args); } refreshToken(...args) { return mocks.refresh(...args); } extractEmailFromJWT() { return "user@example.test"; } } }));
vi.mock("@/lib/oauth/providerHelpers", () => ({ fetchKiroProfileArn: mocks.profile }));
vi.mock("@/lib/oauth/kiroCache", () => ({ detectKiroToken: mocks.cache }));
import { GET, POST } from "../../src/app/api/oauth/[provider]/[action]/route.js";
import { GET as socialAuthorize } from "../../src/app/api/oauth/kiro/social-authorize/route.js";
import { POST as socialExchange } from "../../src/app/api/oauth/kiro/social-exchange/route.js";
import { GET as cacheDetect, POST as cacheImport } from "../../src/app/api/oauth/kiro/auto-import/route.js";
import { rememberDeviceSession, acquireDeviceSession, releaseDeviceSession } from "../../src/lib/oauth/deviceSessions.js";

const params = (provider, action) => ({ params: Promise.resolve({ provider, action }) });
const request = (provider, action, body) => new Request(`https://router.test/api/oauth/${provider}/${action}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.create.mockImplementation(async (data) => ({ id: "connection-1", ...data }));
  mocks.device.mockResolvedValue({ device_code: "private-device-code", user_code: "USER-CODE", verification_uri: "https://official.test/device", expires_in: 600, interval: 5, _clientSecret: "private-client-secret", _clientId: "private-client-id", _zcodePollToken: "private-poll-token" });
  mocks.profile.mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

describe("retained OAuth route security", () => {
  it.each(["constructor", "__proto__", "claude", "unknown"])("rejects unknown/removed provider %s", async (provider) => {
    expect((await GET(request(provider, "device-code"), params(provider, "device-code"))).status).toBe(400);
    expect((await POST(request(provider, "poll", {}), params(provider, "poll"))).status).toBe(400);
    expect(mocks.device).not.toHaveBeenCalled(); expect(mocks.poll).not.toHaveBeenCalled();
  });
  it.each(["start", "callback", "status", "register", "proxy-callback"])("rejects removed action %s", async (action) => {
    expect((await GET(request("kiro", action), params("kiro", action))).status).toBe(400);
    expect((await POST(request("kiro", action, {}), params("kiro", action))).status).toBe(400);
  });
  it.each(["glm", "workbuddy", "workbuddy-ai", "kiro", "kimi", "kilocode"])("keeps %s device flow with server-only device secrets", async (provider) => {
    const response = await GET(request(provider, "device-code"), params(provider, "device-code"));
    const data = await response.json();
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(data.sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/); expect(data.user_code).toBe("USER-CODE");
    const serialized = JSON.stringify(data);
    for (const secret of ["private-device-code", "private-client-secret", "private-client-id", "private-poll-token"]) expect(serialized).not.toContain(secret);
    mocks.poll.mockResolvedValue({ success: true, tokens: { accessToken: "upstream-access", refreshToken: "upstream-refresh", expiresIn: 3600, email: "safe@example.test", providerSpecificData: { clientSecret: "stored-secret" } } });
    const result = await POST(request(provider, "poll", { sessionId: data.sessionId, device_code: "attacker", provider: "openai", authType: "api_key", connection: { id: "overwrite" }, extraData: { _clientSecret: "attacker", tokenUrl: "https://evil.test" } }), params(provider, "poll"));
    expect(result.status).toBe(200);
    expect(mocks.poll).toHaveBeenCalledWith(provider, "private-device-code", null, expect.objectContaining({ _clientSecret: "private-client-secret" }));
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ provider, authType: "oauth", accessToken: "upstream-access", refreshToken: "upstream-refresh" }));
    const safe = await result.json();
    expect(safe.connection).toEqual({ id: "connection-1", provider, email: "safe@example.test", displayName: null });
    expect(JSON.stringify(safe)).not.toMatch(/upstream-access|upstream-refresh|stored-secret/);
    expect((await POST(request(provider, "poll", { sessionId: data.sessionId }), params(provider, "poll"))).status).toBe(400);
  });
  it("preserves pending sessions but rejects cross-provider and replay", async () => {
    const { sessionId } = await (await GET(request("kiro", "device-code"), params("kiro", "device-code"))).json();
    expect((await POST(request("kimi", "poll", { sessionId }), params("kimi", "poll"))).status).toBe(400);
    mocks.poll.mockResolvedValue({ success: false, pending: true, error: "authorization_pending" });
    expect(await (await POST(request("kiro", "poll", { sessionId }), params("kiro", "poll"))).json()).toMatchObject({ pending: true, fatal: false });
    mocks.poll.mockResolvedValue({ success: false, pending: false, error: "denied", errorDescription: "leaked-secret" });
    const denied = await (await POST(request("kiro", "poll", { sessionId }), params("kiro", "poll"))).json();
    expect(JSON.stringify(denied)).not.toContain("leaked-secret");
    expect((await POST(request("kiro", "poll", { sessionId }), params("kiro", "poll"))).status).toBe(400);
  });
  it("rejects arbitrary Kiro regions and upstream URLs before requesting device auth", async () => {
    for (const query of ["start_url=https://evil.test/start&auth_method=idc", "region=us-east-1.evil.test", "start_url=https://safe.awsapps.com/start?url=x&auth_method=idc"]) {
      const response = await GET(new Request(`https://router.test/api/oauth/kiro/device-code?${query}`), params("kiro", "device-code"));
      expect(response.status).toBe(400);
    }
    expect(mocks.device).not.toHaveBeenCalled();
  });
  it("fixes AutoClaw auth fields and never echoes pasted JWT/refresh", async () => {
    mocks.pasted.mockReturnValue({ access: "validated-jwt", refresh: "optional-refresh", expiresAt: Date.now() + 60000, email: "user@example.test", uid: "u1" });
    const response = await POST(request("autoclaw", "exchange", { code: "pasted-jwt", refreshToken: "optional-refresh", provider: "evil", authType: "api_key", accessToken: "override" }), params("autoclaw", "exchange"));
    expect(mocks.pasted).toHaveBeenCalledWith("pasted-jwt", "optional-refresh");
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ provider: "autoclaw", authType: "oauth", accessToken: "validated-jwt", refreshToken: "optional-refresh" }));
    expect(JSON.stringify(await response.json())).not.toMatch(/validated-jwt|optional-refresh/);
    mocks.pasted.mockImplementation(() => { throw new Error("secret-jwt"); });
    expect(JSON.stringify(await (await POST(request("autoclaw", "exchange", { code: "bad" }), params("autoclaw", "exchange"))).json())).not.toContain("secret-jwt");
  });
  it("expires and locks device sessions", () => {
    vi.useFakeTimers();
    const id = rememberDeviceSession("kiro", { expires_in: 1, device_code: "secret" });
    expect(acquireDeviceSession(id, "kiro")).not.toBeNull(); expect(acquireDeviceSession(id, "kiro")).toBeNull();
    releaseDeviceSession(id); expect(acquireDeviceSession(id, "kimi")).toBeNull();
    vi.advanceTimersByTime(1001); expect(acquireDeviceSession(id, "kiro")).toBeNull();
  });
});

describe("Kiro cache import safety", () => {
  it("detects metadata only and imports secrets entirely server-side", async () => {
    mocks.cache.mockResolvedValue({ refreshToken: "aorAAAAAG-private-cache-refresh", clientId: "private-client", clientSecret: "private-cache-secret", region: "us-west-2", authMethod: "idc" });
    const detection = await cacheDetect();
    expect(detection.headers.get("cache-control")).toBe("no-store");
    expect(await detection.json()).toEqual({ found: true, region: "us-west-2", authMethod: "idc" });
    mocks.refresh.mockResolvedValue({ accessToken: "private-access", refreshToken: "rotated-refresh", expiresIn: 3600 });
    const imported = await cacheImport();
    expect(imported.status).toBe(200);
    expect(mocks.refresh).toHaveBeenCalledWith("aorAAAAAG-private-cache-refresh", { region: "us-west-2", authMethod: "idc", clientId: "private-client", clientSecret: "private-cache-secret" });
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ provider: "kiro", authType: "oauth", accessToken: "private-access", refreshToken: "rotated-refresh" }));
    expect(await imported.json()).toEqual({ success: true, connection: { id: "connection-1", provider: "kiro", email: "user@example.test" } });
  });
});

describe("Kiro social state binding", () => {
  it("exchanges one matching session, fixes connection fields and rejects replay", async () => {
    const auth = await (await socialAuthorize(new Request("https://router.test/api/oauth/kiro/social-authorize?provider=google"))).json();
    mocks.exchange.mockResolvedValue({ accessToken: "social-access", refreshToken: "social-refresh", expiresIn: 3600, profileArn: "profile-arn" });
    const body = { code: "approved-code", provider: "google", state: auth.state, codeVerifier: auth.codeVerifier, authType: "api_key", connection: { id: "overwrite" }, tokenUrl: "https://evil.test" };
    const result = await socialExchange(request("kiro", "social-exchange", body));
    expect(result.status).toBe(200);
    expect(mocks.exchange).toHaveBeenCalledWith("approved-code", auth.codeVerifier);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ provider: "kiro", authType: "oauth", providerSpecificData: { profileArn: "profile-arn", region: "us-east-1", authMethod: "social", provider: "Google" } }));
    expect(JSON.stringify(await result.json())).not.toMatch(/social-access|social-refresh/);
    expect((await socialExchange(request("kiro", "social-exchange", body))).status).toBe(400);
    expect(mocks.exchange).toHaveBeenCalledTimes(1);
  });
  it("rejects incorrect state/verifier/provider without token exchange", async () => {
    const auth = await (await socialAuthorize(new Request("https://router.test/api/oauth/kiro/social-authorize?provider=google"))).json();
    for (const body of [{ code: "code", provider: "google", state: "wrong", codeVerifier: auth.codeVerifier }, { code: "code", provider: "github", state: auth.state, codeVerifier: auth.codeVerifier }, { code: "code", provider: "google", state: auth.state, codeVerifier: "wrong" }]) {
      expect((await socialExchange(request("kiro", "social-exchange", body))).status).toBe(400);
    }
    expect(mocks.exchange).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
  });
});
