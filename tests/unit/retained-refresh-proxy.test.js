import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { proxyFetchMock, profileArnMock } = vi.hoisted(() => ({
  proxyFetchMock: vi.fn(), profileArnMock: vi.fn(),
}));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetchMock }));
vi.mock("../../src/lib/oauth/providers.js", () => ({ fetchKiroProfileArn: profileArnMock }));
vi.mock("node:os", () => ({
  platform: () => "linux", arch: () => "x64", hostname: () => "synthetic-proxy-host",
}));

const PROXY = {
  connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.example.test:8080", strictProxy: true,
};
const PROFILE = "arn:aws:codewhisperer:us-east-1:123456789012:profile/SYNTHETIC";
const EXTERNAL_CLIENT = "00000000-0000-4000-8000-000000000000";
const EXTERNAL_ENDPOINT = "https://login.microsoftonline.com/synthetic-tenant/oauth2/v2.0/token";
const AUTO_TOKEN = `test.${Buffer.from(JSON.stringify({ device_id: "synthetic-device", source_id: "autoclaw" })).toString("base64url")}.signature`;
const CASES = [
  { name: "autoclaw", provider: "autoclaw", token: AUTO_TOKEN, url: "https://autoglm-api.autoglm.ai/userapi/v1/refresh", payload: { code: 0, data: { access_token: "synthetic-next-access", refresh_token: "synthetic-rotated-refresh" } } },
  { name: "workbuddy", provider: "workbuddy", token: "synthetic-workbuddy-refresh", url: "https://copilot.tencent.com/v2/plugin/auth/token/refresh", payload: { code: 0, data: { accessToken: "synthetic-next-access", refreshToken: "synthetic-rotated-refresh", expiresIn: 3600 } }, rejects: true },
  { name: "workbuddy-ai", provider: "workbuddy-ai", token: "synthetic-workbuddy-ai-refresh", url: "https://www.workbuddy.ai/v2/plugin/auth/token/refresh", payload: { code: 0, data: { accessToken: "synthetic-next-access", refreshToken: "synthetic-rotated-refresh", expiresIn: 3600 } }, rejects: true },
  { name: "kimi", provider: "kimi", token: "synthetic-kimi-refresh", data: { deviceId: "synthetic-proxy-device" }, url: "https://auth.kimi.com/api/oauth/token", payload: { access_token: "synthetic-next-access", refresh_token: "synthetic-rotated-refresh", expires_in: 3600 } },
  { name: "kiro external-IDP", provider: "kiro", token: "synthetic-external-refresh", data: { authMethod: "external_idp", clientId: EXTERNAL_CLIENT, tokenEndpoint: EXTERNAL_ENDPOINT, scope: `api://${EXTERNAL_CLIENT}/codewhisperer:conversations offline_access` }, url: EXTERNAL_ENDPOINT, payload: { access_token: "synthetic-next-access", refresh_token: "synthetic-rotated-refresh", expires_in: 3600 }, rejects: true },
  { name: "kiro IDC", provider: "kiro", token: "synthetic-idc-refresh", data: { authMethod: "idc", region: "eu-west-1", clientId: "synthetic-client", clientSecret: "synthetic-secret", profileArn: PROFILE }, url: "https://oidc.eu-west-1.amazonaws.com/token", payload: { accessToken: "synthetic-next-access", refreshToken: "synthetic-rotated-refresh", expiresIn: 3600 }, rejects: true },
  { name: "kiro social", provider: "kiro", token: "synthetic-social-refresh", data: { authMethod: "google", profileArn: PROFILE }, url: "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken", payload: { accessToken: "synthetic-next-access", refreshToken: "synthetic-rotated-refresh", expiresIn: 3600 }, rejects: true },
];
let fetchMock;
let log;
const respond = (payload, status = 200) => new Response(JSON.stringify(payload), {
  status, headers: { "Content-Type": "application/json" },
});
const credentials = (item) => ({
  id: `synthetic-${item.name}`, accessToken: "synthetic-old-access", refreshToken: item.token,
  providerSpecificData: item.data,
});

beforeEach(() => {
  vi.resetModules();
  proxyFetchMock.mockReset().mockRejectedValue(new Error("Unexpected mocked proxy call"));
  profileArnMock.mockReset().mockResolvedValue(null);
  fetchMock = vi.fn().mockRejectedValue(new Error("Direct fetch forbidden in account-proxy regression"));
  vi.stubGlobal("fetch", fetchMock);
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function directRefresh(item, options = PROXY) {
  const helpers = await import("../../open-sse/services/tokenRefresh/providers.js");
  if (item.provider === "autoclaw") return helpers.refreshAutoClawToken(item.token, log, false, "synthetic-old-access", options);
  if (item.provider === "workbuddy") return helpers.refreshCodebuddyToken(item.token, log, undefined, options);
  if (item.provider === "workbuddy-ai") return helpers.refreshCodebuddyIntlToken(item.token, log, undefined, options);
  if (item.provider === "kimi") return helpers.refreshKimiToken(item.token, credentials(item), log, options);
  return helpers.refreshKiroToken(item.token, item.data, log, options);
}

function expectTransport(item) {
  expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  const [url, init, options] = proxyFetchMock.mock.calls[0];
  expect(url).toBe(item.url);
  expect(options).toBe(PROXY);
  expect(init.method).toBe("POST");
  if (item.provider === "kimi") {
    expect(init.headers["X-Msh-Device-Id"]).toBe("synthetic-proxy-device");
    expect(init.body.has("client_secret")).toBe(false);
  }
  expect(fetchMock).not.toHaveBeenCalled();
  expect(profileArnMock).not.toHaveBeenCalled();
}

describe("explicit account proxy on retained refresh helpers", () => {
  it.each(CASES)("$name forwards strict proxy without a direct credential request", async (item) => {
    proxyFetchMock.mockResolvedValueOnce(respond(item.payload));
    const result = await directRefresh(item);
    expect(result).toMatchObject({ accessToken: "synthetic-next-access", refreshToken: "synthetic-rotated-refresh" });
    expectTransport(item);
  });

  it("generic Kimi refresh also forwards optional fifth proxy options", async () => {
    const { refreshAccessToken } = await import("../../open-sse/services/tokenRefresh/providers.js");
    const item = CASES.find(({ provider }) => provider === "kimi");
    proxyFetchMock.mockResolvedValueOnce(respond(item.payload));
    expect(await refreshAccessToken("kimi", item.token, credentials(item), log, PROXY)).toMatchObject({ accessToken: "synthetic-next-access" });
    expectTransport(item);
  });

  it.each(CASES)("$name never falls back to direct fetch when its strict proxy fails", async (item) => {
    proxyFetchMock.mockRejectedValue(new Error("Synthetic strict proxy unavailable"));
    if (item.rejects) await expect(directRefresh(item)).rejects.toThrow("Synthetic strict proxy unavailable");
    else expect(await directRefresh(item)).toBeNull();
    expect(proxyFetchMock).toHaveBeenCalled();
    for (const [, , options] of proxyFetchMock.mock.calls) expect(options).toBe(PROXY);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(profileArnMock).not.toHaveBeenCalled();
  });
});

describe.each(["getAccessToken", "refreshTokenByProvider", "refreshProviderCredentials"])("%s account proxy forwarding", (entrypoint) => {
  it.each(CASES)("$name keeps caller proxy options through dispatch and refresh", async (item) => {
    const entrypoints = entrypoint === "refreshProviderCredentials"
      ? await import("../../open-sse/services/oauthCredentialManager.js")
      : await import("../../open-sse/services/tokenRefresh.js");
    proxyFetchMock.mockResolvedValueOnce(respond(item.payload));

    const result = await entrypoints[entrypoint](item.provider, credentials(item), log, PROXY);

    expect(result).toMatchObject({ accessToken: "synthetic-next-access", refreshToken: "synthetic-rotated-refresh" });
    expectTransport(item);
  });
});

describe("Kiro nested profile discovery retains strict account proxy", () => {
  it.each(["idc", "google"])("%s preserves the baseline region and forwards strict options into the actual profile helper", async (authMethod) => {
    const { fetchKiroProfileArn } = await vi.importActual("../../src/lib/oauth/providerHelpers.js");
    profileArnMock.mockImplementationOnce(fetchKiroProfileArn);
    const data = authMethod === "idc"
      ? { authMethod, region: "eu-west-1", clientId: "synthetic-client", clientSecret: "synthetic-secret" }
      : { authMethod };
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh/providers.js");
    proxyFetchMock
      .mockResolvedValueOnce(respond({ accessToken: "synthetic-next-access", expiresIn: 3600 }))
      .mockResolvedValueOnce(respond({ profiles: [{ arn: ` ${PROFILE} ` }] }));

    const result = await refreshKiroToken(`synthetic-${authMethod}-nested-refresh`, data, log, PROXY);

    expect(result.providerSpecificData).toEqual({ profileArn: PROFILE });
    expect(profileArnMock).toHaveBeenCalledExactlyOnceWith("synthetic-next-access", undefined, PROXY);
    expect(proxyFetchMock).toHaveBeenCalledTimes(2);
    expect(proxyFetchMock.mock.calls[1]).toEqual([
      "https://codewhisperer.us-east-1.amazonaws.com/ListAvailableProfiles",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: "Bearer synthetic-next-access" },
        body: JSON.stringify({ maxResults: 10 }),
      },
      PROXY,
    ]);
    for (const [, , options] of proxyFetchMock.mock.calls) expect(options).toBe(PROXY);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a nested profile strict-proxy failure does not retry directly or discard usable refreshed tokens", async () => {
    const { fetchKiroProfileArn } = await vi.importActual("../../src/lib/oauth/providerHelpers.js");
    profileArnMock.mockImplementationOnce(fetchKiroProfileArn);
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh/providers.js");
    proxyFetchMock
      .mockResolvedValueOnce(respond({ accessToken: "synthetic-next-access", expiresIn: 3600 }))
      .mockRejectedValueOnce(new Error("Synthetic strict proxy unavailable"));

    const result = await refreshKiroToken("synthetic-social-refresh", { authMethod: "google" }, log, PROXY);

    expect(result).toEqual({ accessToken: "synthetic-next-access", refreshToken: "synthetic-social-refresh", expiresIn: 3600 });
    expect(profileArnMock).toHaveBeenCalledExactlyOnceWith("synthetic-next-access", undefined, PROXY);
    expect(proxyFetchMock).toHaveBeenCalledTimes(2);
    for (const [, , options] of proxyFetchMock.mock.calls) expect(options).toBe(PROXY);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
