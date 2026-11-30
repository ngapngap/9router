import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { proxyFetchMock, profileArnMock, externalRefreshMock } = vi.hoisted(() => ({
  proxyFetchMock: vi.fn(),
  profileArnMock: vi.fn(),
  externalRefreshMock: vi.fn(),
}));

// Neither the transport module (which captures global fetch) nor the OAuth
// barrel (which loads the app) may run in this isolated helper regression.
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: proxyFetchMock }));
vi.mock("../../src/lib/oauth/providers.js", () => ({ fetchKiroProfileArn: profileArnMock }));
vi.mock("../../src/lib/oauth/kiroExternalIdp.js", () => ({
  buildExternalIdpRefreshParams: externalRefreshMock,
}));
vi.mock("node:os", () => ({
  platform: () => "linux", arch: () => "x64", hostname: () => "synthetic-test-host",
}));
vi.mock("../../open-sse/config/providers.js", async (importOriginal) => {
  const config = await importOriginal();
  return {
    ...config,
    PROVIDERS: {
      ...config.PROVIDERS,
      // Device-flow Kimi must never send a client_secret, even if a restored
      // registry or fork happens to supply one.
      kimi: { ...config.PROVIDERS.kimi, clientSecret: "synthetic-unused-secret" },
    },
  };
});

const load = () => import("../../open-sse/services/tokenRefresh/providers.js");
const EXTERNAL_ENDPOINT = "https://login.microsoftonline.com/test-tenant/oauth2/v2.0/token";
const EXTERNAL_CLIENT = "00000000-0000-4000-8000-000000000000";
const EXTERNAL_SCOPE = `api://${EXTERNAL_CLIENT}/codewhisperer:conversations offline_access`;
const PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:123456789012:profile/TEST";
const proxyOptions = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.example.test:8080", strictProxy: true };

let fetchMock;
let log;

function respond(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

function camelTokens(extra = {}) {
  return { accessToken: "synthetic-next-access", refreshToken: "synthetic-rotated-refresh", expiresIn: 3600, ...extra };
}

beforeEach(() => {
  vi.resetModules();
  proxyFetchMock.mockReset().mockRejectedValue(new Error("Unexpected proxy request in isolated refresh test"));
  profileArnMock.mockReset().mockResolvedValue(null);
  externalRefreshMock.mockReset().mockImplementation((refreshToken, providerSpecificData) => ({
    tokenEndpoint: EXTERNAL_ENDPOINT,
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: EXTERNAL_CLIENT, refresh_token: refreshToken, scope: EXTERNAL_SCOPE }),
    providerSpecificData: {
      ...providerSpecificData,
      authMethod: "external_idp", clientId: EXTERNAL_CLIENT, tokenEndpoint: EXTERNAL_ENDPOINT, scope: EXTERNAL_SCOPE,
    },
  }));
  fetchMock = vi.fn().mockRejectedValue(new Error("Unexpected fetch in isolated refresh test"));
  vi.stubGlobal("fetch", fetchMock);
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Kimi device-flow refresh", () => {
  it.each(["refreshKimiToken", "refreshAccessToken"])("%s uses the Kimi form endpoint and stable device headers without client_secret", async (entrypoint) => {
    const { [entrypoint]: refresh } = await load();
    fetchMock.mockResolvedValueOnce(respond({ access_token: "synthetic-kimi-access", refresh_token: "synthetic-kimi-rotated", expires_in: 7200 }));
    const credentials = { providerSpecificData: { deviceId: " stable-kimi-device " } };
    const args = ["synthetic-kimi-refresh", credentials, log];

    const result = await refresh(...(entrypoint === "refreshAccessToken" ? ["kimi", ...args] : args));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://auth.kimi.com/api/oauth/token");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json",
      "X-Msh-Platform": "9router", "X-Msh-Device-Id": "stable-kimi-device",
      "X-Msh-Device-Name": "synthetic-test-host", "X-Msh-Device-Model": "Linux x64",
    });
    expect(init.headers["X-Msh-Version"]).toBeTypeOf("string");
    expect(init.headers["X-Msh-Version"].length).toBeGreaterThan(0);
    expect(init.body).toBeInstanceOf(URLSearchParams);
    expect(Object.fromEntries(init.body.entries())).toEqual({
      grant_type: "refresh_token", refresh_token: "synthetic-kimi-refresh", client_id: "17e5f671-d194-4dfb-9706-5516cb48c098",
    });
    expect(init.headers).not.toHaveProperty("Authorization");
    expect(result).toEqual({ accessToken: "synthetic-kimi-access", refreshToken: "synthetic-kimi-rotated", expiresIn: 7200 });
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(profileArnMock).not.toHaveBeenCalled();
  });

  it("retains the old refresh token when upstream omits rotation", async () => {
    const { refreshKimiToken } = await load();
    fetchMock.mockResolvedValueOnce(respond({ access_token: "synthetic-kimi-access", expires_in: 3600 }));
    expect(await refreshKimiToken("synthetic-kimi-refresh", { providerSpecificData: { deviceId: "device" } }, log)).toEqual({
      accessToken: "synthetic-kimi-access", refreshToken: "synthetic-kimi-refresh", expiresIn: 3600,
    });
  });

  it("deduplicates its wrapper and generic entrypoint on the old Kimi token", async () => {
    const { refreshKimiToken, refreshAccessToken } = await load();
    fetchMock.mockResolvedValueOnce(respond({ access_token: "synthetic-kimi-access", expires_in: 3600 }));
    const credentials = { providerSpecificData: { deviceId: "device" } };
    const [first, second] = await Promise.all([
      refreshKimiToken("synthetic-kimi-refresh", credentials, log),
      refreshAccessToken("kimi", "synthetic-kimi-refresh", credentials, log),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it("does not send missing tokens", async () => {
    const { refreshKimiToken } = await load();
    expect(await refreshKimiToken("", {}, log)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed on HTTP rejection", async () => {
    const { refreshKimiToken } = await load();
    fetchMock.mockResolvedValueOnce(respond({ error: "invalid_grant" }, 400));
    expect(await refreshKimiToken("synthetic-kimi-refresh", {}, log)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalled();
  });
});

describe("Kiro external-IDP refresh", () => {
  it("uses validated form params and preserves normalized external-IDP metadata", async () => {
    const { refreshKiroToken } = await load();
    const data = { authMethod: "external_idp", profileArn: PROFILE_ARN, region: "us-east-1", custom: "preserved" };
    proxyFetchMock.mockResolvedValueOnce(respond({ access_token: "synthetic-external-access", refresh_token: "synthetic-external-rotated", expires_in: 3600 }));

    const result = await refreshKiroToken("synthetic-external-refresh", data, log, proxyOptions);

    expect(externalRefreshMock).toHaveBeenCalledExactlyOnceWith("synthetic-external-refresh", data);
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
    const [url, init, actualProxy] = proxyFetchMock.mock.calls[0];
    expect(url).toBe(EXTERNAL_ENDPOINT);
    expect(actualProxy).toBe(proxyOptions);
    expect(init).toMatchObject({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" } });
    expect(init.body).toBeInstanceOf(URLSearchParams);
    expect(Object.fromEntries(init.body.entries())).toEqual({ grant_type: "refresh_token", client_id: EXTERNAL_CLIENT, refresh_token: "synthetic-external-refresh", scope: EXTERNAL_SCOPE });
    expect(result).toEqual({
      accessToken: "synthetic-external-access", refreshToken: "synthetic-external-rotated", expiresIn: 3600,
      providerSpecificData: { ...data, clientId: EXTERNAL_CLIENT, tokenEndpoint: EXTERNAL_ENDPOINT, scope: EXTERNAL_SCOPE },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(profileArnMock).not.toHaveBeenCalled();
  });

  it("never fetches when the external-IDP validator rejects stored credentials", async () => {
    const { refreshKiroToken } = await load();
    externalRefreshMock.mockImplementationOnce(() => { throw new Error("token_endpoint must be a Microsoft login endpoint"); });

    expect(await refreshKiroToken("synthetic-external-refresh", { authMethod: "external_idp", tokenEndpoint: "https://attacker.example.test/token" }, log)).toBeNull();

    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalled();
  });

  it("uses the actual restored helper signature and normalizes snake-case stored metadata", async () => {
    const { buildExternalIdpRefreshParams } = await vi.importActual("../../src/lib/oauth/kiroExternalIdp.js");
    externalRefreshMock.mockImplementationOnce(buildExternalIdpRefreshParams);
    const { refreshKiroToken } = await load();
    const data = {
      authMethod: "external_idp", client_id: ` ${EXTERNAL_CLIENT} `,
      token_endpoint: EXTERNAL_ENDPOINT, scopes: [`api://${EXTERNAL_CLIENT}/codewhisperer:conversations`, "offline_access"],
      profileArn: PROFILE_ARN, region: "us-east-1",
    };
    proxyFetchMock.mockResolvedValueOnce(respond({ access_token: "synthetic-external-access", expires_in: 3600 }));

    const result = await refreshKiroToken("synthetic-external-refresh", data, log, proxyOptions);

    expect(externalRefreshMock).toHaveBeenCalledExactlyOnceWith("synthetic-external-refresh", data);
    const [url, init] = proxyFetchMock.mock.calls[0];
    expect(url).toBe(EXTERNAL_ENDPOINT);
    expect(Object.fromEntries(init.body.entries())).toEqual({
      grant_type: "refresh_token", client_id: EXTERNAL_CLIENT, refresh_token: "synthetic-external-refresh", scope: EXTERNAL_SCOPE,
    });
    expect(result).toEqual({
      accessToken: "synthetic-external-access", refreshToken: "synthetic-external-refresh", expiresIn: 3600,
      providerSpecificData: { ...data, clientId: EXTERNAL_CLIENT, tokenEndpoint: EXTERNAL_ENDPOINT, scope: EXTERNAL_SCOPE },
    });
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "https://attacker.example.test/oauth2/token",
    "https://login.microsoftonline.com.attacker.example.test/test/oauth2/v2.0/token",
    "http://login.microsoftonline.com/test/oauth2/v2.0/token",
    "https://login.microsoftonline.com/test/oauth2/v2.0/token?sendTo=attacker",
  ])("the real validator prevents fetching an unsafe stored endpoint: %s", async (tokenEndpoint) => {
    const { buildExternalIdpRefreshParams } = await vi.importActual("../../src/lib/oauth/kiroExternalIdp.js");
    externalRefreshMock.mockImplementationOnce(buildExternalIdpRefreshParams);
    const { refreshKiroToken } = await load();

    const result = await refreshKiroToken("synthetic-external-refresh", {
      authMethod: "external_idp", clientId: EXTERNAL_CLIENT, tokenEndpoint, scope: EXTERNAL_SCOPE,
    }, log);

    expect(result).toBeNull();
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalled();
  });

  it("retains the old external-IDP refresh token when rotation is absent", async () => {
    const { refreshKiroToken } = await load();
    proxyFetchMock.mockResolvedValueOnce(respond({ access_token: "synthetic-external-access", expires_in: 3600 }));
    expect(await refreshKiroToken("synthetic-external-refresh", { authMethod: "external_idp" }, log)).toMatchObject({ refreshToken: "synthetic-external-refresh" });
  });
});

describe.each(["getAccessToken", "refreshTokenByProvider"])("%s Kiro/Kimi dispatch", (entrypoint) => {
  it("routes Kimi through its device headers and re-exports the retained helpers", async () => {
    const dispatch = await import("../../open-sse/services/tokenRefresh.js");
    fetchMock.mockResolvedValueOnce(respond({ access_token: "synthetic-kimi-access", expires_in: 3600 }));

    const result = await dispatch[entrypoint]("kimi", {
      refreshToken: "synthetic-kimi-refresh", providerSpecificData: { deviceId: "dispatch-kimi-device" },
    }, log);

    expect(result).toEqual({ accessToken: "synthetic-kimi-access", refreshToken: "synthetic-kimi-refresh", expiresIn: 3600 });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://auth.kimi.com/api/oauth/token", expect.objectContaining({
      headers: expect.objectContaining({ "X-Msh-Device-Id": "dispatch-kimi-device" }),
    }));
    expect(dispatch.refreshKimiToken).toBeTypeOf("function");
    expect(dispatch.refreshKiroToken).toBeTypeOf("function");
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { authMethod: "external_idp", endpoint: EXTERNAL_ENDPOINT },
    { authMethod: "idc", endpoint: "https://oidc.eu-west-1.amazonaws.com/token" },
    { authMethod: "google", endpoint: "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken" },
  ])("forwards Kiro $authMethod metadata to the specialized refresh helper", async ({ authMethod, endpoint }) => {
    const dispatch = await import("../../open-sse/services/tokenRefresh.js");
    const data = {
      authMethod, profileArn: PROFILE_ARN, region: "eu-west-1",
      ...(authMethod === "idc" ? { clientId: "synthetic-client", clientSecret: "synthetic-secret" } : {}),
    };
    proxyFetchMock.mockResolvedValueOnce(respond(authMethod === "external_idp"
      ? { access_token: "synthetic-next-access", refresh_token: "synthetic-rotated-refresh", expires_in: 3600 }
      : camelTokens()));

    const result = await dispatch[entrypoint]("kiro", {
      refreshToken: "synthetic-kiro-refresh", providerSpecificData: data,
    }, log);

    expect(result).toMatchObject(camelTokens());
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
    expect(proxyFetchMock.mock.calls[0][0]).toBe(endpoint);
    if (authMethod === "external_idp") {
      expect(externalRefreshMock).toHaveBeenCalledExactlyOnceWith("synthetic-kiro-refresh", data);
      expect(result.providerSpecificData).toMatchObject(data);
    } else {
      const body = JSON.parse(proxyFetchMock.mock.calls[0][1].body);
      expect(body).toMatchObject({ refreshToken: "synthetic-kiro-refresh" });
      if (authMethod === "idc") expect(body).toMatchObject({ clientId: "synthetic-client", clientSecret: "synthetic-secret" });
    }
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Kiro device and social refresh", () => {
  it.each([
    { authMethod: "idc", region: "eu-west-1", expectedRegion: "eu-west-1" },
    { authMethod: "idc", region: undefined, expectedRegion: "us-east-1" },
    { authMethod: "builder-id", region: "eu-west-1", expectedRegion: "us-east-1" },
  ])("$authMethod uses the expected $expectedRegion AWS OIDC endpoint", async ({ authMethod, region, expectedRegion }) => {
    const { refreshKiroToken } = await load();
    const data = { authMethod, region, clientId: "synthetic-client", clientSecret: "synthetic-client-secret", profileArn: PROFILE_ARN };
    proxyFetchMock.mockResolvedValueOnce(respond(camelTokens()));

    const result = await refreshKiroToken("synthetic-device-refresh", data, log, proxyOptions);

    expect(proxyFetchMock).toHaveBeenCalledExactlyOnceWith(`https://oidc.${expectedRegion}.amazonaws.com/token`, expect.objectContaining({ method: "POST" }), proxyOptions);
    const init = proxyFetchMock.mock.calls[0][1];
    expect(init.headers).toEqual({ "Content-Type": "application/json", Accept: "application/json" });
    expect(JSON.parse(init.body)).toEqual({ clientId: "synthetic-client", clientSecret: "synthetic-client-secret", refreshToken: "synthetic-device-refresh", grantType: "refresh_token" });
    expect(result).toEqual(camelTokens());
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(externalRefreshMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects IDC region injection before sending client credentials", async () => {
    const { refreshKiroToken } = await load();
    const result = await refreshKiroToken("synthetic-device-refresh", {
      authMethod: "idc", region: "us-east-1.attacker.example.test/steal?", clientId: "synthetic-client", clientSecret: "synthetic-client-secret",
    }, log);
    expect(result).toBeNull();
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalled();
  });

  it("uses the registry social endpoint and refreshToken JSON with the CLI user agent", async () => {
    const { refreshKiroToken } = await load();
    proxyFetchMock.mockResolvedValueOnce(respond(camelTokens()));

    expect(await refreshKiroToken("synthetic-social-refresh", { authMethod: "google", profileArn: PROFILE_ARN }, log, proxyOptions)).toEqual(camelTokens());

    expect(proxyFetchMock).toHaveBeenCalledExactlyOnceWith("https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "kiro-cli/1.0.0" },
      body: JSON.stringify({ refreshToken: "synthetic-social-refresh" }),
    }, proxyOptions);
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["idc", "google"])("%s uses a returned profile ARN without probing and returns only its metadata patch", async (authMethod) => {
    const { refreshKiroToken } = await load();
    const data = { authMethod, ...(authMethod === "idc" ? { clientId: "client", clientSecret: "secret", region: "us-east-1" } : {}) };
    proxyFetchMock.mockResolvedValueOnce(respond(camelTokens({ profileArn: `  ${PROFILE_ARN}  ` })));

    const result = await refreshKiroToken(`synthetic-${authMethod}-refresh`, data, log);

    expect(result.providerSpecificData).toEqual({ profileArn: PROFILE_ARN });
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(data).not.toHaveProperty("profileArn");
  });

  it.each(["idc", "google"])("%s discovers a missing profile ARN from the new access token", async (authMethod) => {
    const { refreshKiroToken } = await load();
    const data = { authMethod, ...(authMethod === "idc" ? { clientId: "client", clientSecret: "secret", region: "us-east-1" } : {}) };
    proxyFetchMock.mockResolvedValueOnce(respond(camelTokens({ refreshToken: undefined })));
    profileArnMock.mockResolvedValueOnce(PROFILE_ARN);

    const result = await refreshKiroToken(`synthetic-${authMethod}-refresh`, data, log, proxyOptions);

    expect(profileArnMock).toHaveBeenCalledExactlyOnceWith("synthetic-next-access", undefined, proxyOptions);
    expect(result).toEqual({ accessToken: "synthetic-next-access", refreshToken: `synthetic-${authMethod}-refresh`, expiresIn: 3600, providerSpecificData: { profileArn: PROFILE_ARN } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not replace an already-bound profile ARN with a different upstream ARN", async () => {
    const { refreshKiroToken } = await load();
    proxyFetchMock.mockResolvedValueOnce(respond(camelTokens({ profileArn: "different-arn" })));
    const result = await refreshKiroToken("synthetic-social-refresh", { profileArn: PROFILE_ARN }, log);
    expect(result).not.toHaveProperty("providerSpecificData");
    expect(profileArnMock).not.toHaveBeenCalled();
  });

  it("does not invent a profile ARN when discovery has none", async () => {
    const { refreshKiroToken } = await load();
    proxyFetchMock.mockResolvedValueOnce(respond(camelTokens()));
    expect(await refreshKiroToken("synthetic-social-refresh", {}, log)).toEqual(camelTokens());
    expect(profileArnMock).toHaveBeenCalledExactlyOnceWith("synthetic-next-access", undefined, null);
  });

  it("deduplicates concurrent and recently completed Kiro refreshes", async () => {
    const { refreshKiroToken } = await load();
    proxyFetchMock.mockResolvedValueOnce(respond(camelTokens()));
    const data = { profileArn: PROFILE_ARN };
    const first = refreshKiroToken("synthetic-social-refresh", data, log);
    const second = refreshKiroToken("synthetic-social-refresh", data, log);
    expect(await second).toEqual(await first);
    expect(await refreshKiroToken("synthetic-social-refresh", data, log)).toEqual(camelTokens());
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not send missing tokens", async () => {
    const { refreshKiroToken } = await load();
    expect(await refreshKiroToken("", {}, log)).toBeNull();
    expect(proxyFetchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["external_idp", "idc", "google"])("%s fails closed on HTTP rejection without profile discovery", async (authMethod) => {
    const { refreshKiroToken } = await load();
    proxyFetchMock.mockResolvedValueOnce(respond({ error: "invalid_grant" }, 400));
    const data = { authMethod, ...(authMethod === "idc" ? { clientId: "client", clientSecret: "secret", region: "us-east-1" } : {}) };
    expect(await refreshKiroToken(`synthetic-${authMethod}-refresh`, data, log)).toBeNull();
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
    expect(profileArnMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalled();
  });
});
