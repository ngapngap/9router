import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ proxy: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/network/initOutboundProxy", () => ({ ensureOutboundProxyInitialized: async () => true }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxy }));
import { getProvider, requestDeviceCode, pollForToken, fetchKiroProfileArn } from "../../src/lib/oauth/providers/index.js";
import { validatePastedToken } from "../../src/lib/oauth/providers/autoclaw.js";
import { validateMicrosoftTokenEndpoint } from "../../src/lib/oauth/kiroExternalIdp.js";
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const jwt = (payload) => `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal("fetch", mocks.fetch); });
afterEach(() => vi.unstubAllGlobals());

describe("retained OAuth implementations", () => {
  it("accepts only unexpired AutoClaw JWT and preserves optional refresh/uid", () => {
    const access = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, user_id: 42, sub: "account" });
    expect(validatePastedToken(`Bearer ${access}`, "Bearer refresh")).toMatchObject({ access, refresh: "refresh", uid: "42", accountId: "account" });
    expect(validatePastedToken(access)).toMatchObject({ refresh: "" });
    for (const token of ["not.jwt", "x.invalid.y", jwt({ exp: 1 }), jwt({ exp: "99999999999" }), jwt({ sub: "none" })]) expect(() => validatePastedToken(token)).toThrow();
  });
  it.each(["constructor", "__proto__", "claude"])("rejects removed/prototype provider %s", (provider) => expect(() => getProvider(provider)).toThrow("Unknown OAuth provider"));
  it.each(["workbuddy", "workbuddy-ai"])("keeps %s device flow and persists fetched uid", async (provider) => {
    mocks.fetch.mockResolvedValueOnce(response({ code: 0, data: { state: "state-1", authUrl: "https://official.test/signin" } })).mockResolvedValueOnce(response({ code: 11217 })).mockResolvedValueOnce(response({ code: 0, data: { accessToken: "access", refreshToken: "refresh", expiresIn: 3600 } })).mockResolvedValueOnce(response({ code: 0, data: { uid: "fetched-uid" } }));
    const device = await requestDeviceCode(provider, undefined, { tokenUrl: "https://evil.test" });
    expect(device.device_code).toBe("state-1"); expect(String(mocks.fetch.mock.calls[0][0])).not.toContain("evil.test");
    expect(await pollForToken(provider, device.device_code, null, device)).toMatchObject({ success: false, pending: true });
    expect(await pollForToken(provider, device.device_code, null, device)).toMatchObject({ success: true, tokens: { accessToken: "access", refreshToken: "refresh", providerSpecificData: { uid: "fetched-uid" } } });
  });
  it("keeps Kiro registration, regional device grant and refresh metadata", async () => {
    mocks.fetch.mockResolvedValueOnce(response({ clientId: "client", clientSecret: "secret" })).mockResolvedValueOnce(response({ deviceCode: "device", userCode: "USER", verificationUri: "https://device.sso.us-west-2.amazonaws.com", expiresIn: 600 })).mockResolvedValueOnce(response({ accessToken: jwt({ email: "user@example.test" }), refreshToken: "refresh", expiresIn: 3600, profileArn: "profile" }));
    const device = await requestDeviceCode("kiro", null, { region: "us-west-2", authMethod: "idc", startUrl: "https://tenant.awsapps.com/start" });
    expect(mocks.fetch.mock.calls[0][0]).toBe("https://oidc.us-west-2.amazonaws.com/client/register");
    expect(JSON.parse(mocks.fetch.mock.calls[1][1].body)).toMatchObject({ clientId: "client", clientSecret: "secret", startUrl: "https://tenant.awsapps.com/start" });
    const result = await pollForToken("kiro", device.device_code, null, device);
    expect(result).toMatchObject({ success: true, tokens: { email: "user@example.test", providerSpecificData: { region: "us-west-2", clientId: "client", clientSecret: "secret", authMethod: "idc", profileArn: "profile" } } });
    expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toMatchObject({ clientId: "client", clientSecret: "secret", deviceCode: "device", grantType: "urn:ietf:params:oauth:grant-type:device_code" });
    await expect(requestDeviceCode("kiro", null, { region: "us-east-1.evil.test" })).rejects.toThrow("Invalid region");
  });
  it("keeps Kimi device identity stable across device and poll calls", async () => {
    mocks.fetch.mockResolvedValueOnce(response({ device_code: "kimi-device", user_code: "KIMI", verification_uri: "https://auth.kimi.test", expires_in: 600 })).mockResolvedValueOnce(response({ access_token: "kimi-access", refresh_token: "kimi-refresh", expires_in: 3600 }));
    const device = await requestDeviceCode("kimi");
    const result = await pollForToken("kimi", device.device_code, null, device);
    expect(device._kimiDeviceId).toBeTruthy();
    expect(result).toMatchObject({ success: true, tokens: { accessToken: "kimi-access", refreshToken: "kimi-refresh", providerSpecificData: { deviceId: device._kimiDeviceId, authMethod: "device_code" } } });
    expect(mocks.fetch.mock.calls[0][1].headers).toEqual(expect.objectContaining({ "X-Msh-Device-Id": device._kimiDeviceId }));
    expect(mocks.fetch.mock.calls[1][1].headers).toEqual(expect.objectContaining({ "X-Msh-Device-Id": device._kimiDeviceId }));
    expect(getProvider("kimi-coding")).toBe(getProvider("kimi"));
  });
  it("keeps Kilocode pending/approved and organization metadata", async () => {
    mocks.fetch.mockResolvedValueOnce(response({ code: "device/code", verificationUrl: "https://app.kilo.ai/device" })).mockResolvedValueOnce(response({}, 202)).mockResolvedValueOnce(response({ status: "approved", token: "kilo-access", userEmail: "user@example.test" })).mockResolvedValueOnce(response({ organizations: [{ id: "org-1" }] }));
    const device = await requestDeviceCode("kilocode");
    expect(await pollForToken("kilocode", device.device_code, null, device)).toMatchObject({ pending: true });
    const result = await pollForToken("kilocode", device.device_code, null, device);
    expect(result).toMatchObject({ success: true, tokens: { accessToken: "kilo-access", email: "user@example.test", providerSpecificData: { orgId: "org-1" } } });
    expect(mocks.fetch.mock.calls[1][0]).toMatch(/device%2Fcode$/);
  });
  it("threads proxy options into regional Kiro profile lookup and fails safely", async () => {
    const proxy = { strictProxy: true, connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test", proxyPoolId: "pool" };
    mocks.proxy.mockResolvedValue(response({ profiles: [{ arn: "profile-arn" }] }));
    expect(await fetchKiroProfileArn("access", "us-west-2", proxy)).toBe("profile-arn");
    expect(mocks.proxy).toHaveBeenCalledWith("https://codewhisperer.us-west-2.amazonaws.com/ListAvailableProfiles", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer access" }) }), proxy);
    mocks.proxy.mockRejectedValue(new Error("secret error"));
    expect(await fetchKiroProfileArn("access")).toBeNull();
    await expect(fetchKiroProfileArn("access", "us-east-1.attacker.test", proxy)).rejects.toThrow("Invalid region");
  });
  it.each(["https://evil.test/tenant/oauth2/v2.0/token", "http://login.microsoftonline.com/tenant/oauth2/v2.0/token", "https://user:pass@login.microsoftonline.com/tenant/oauth2/v2.0/token", "https://login.microsoftonline.com:444/tenant/oauth2/v2.0/token", "https://login.microsoftonline.com/tenant/oauth2/v2.0/token?redirect=evil"])("rejects arbitrary external token endpoint %s", (url) => expect(() => validateMicrosoftTokenEndpoint(url)).toThrow());
});
