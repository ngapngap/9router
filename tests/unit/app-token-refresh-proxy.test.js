import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  latest: vi.fn(), persist: vi.fn(), resolve: vi.fn(), pool: vi.fn(),
  getAccessToken: vi.fn(), refreshTokenByProvider: vi.fn(), manager: vi.fn(), shouldRefresh: vi.fn(),
  info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}));
vi.mock("../../src/lib/localDb.js", () => ({
  getProviderConnectionById: mocks.latest, updateProviderConnection: mocks.persist,
}));
vi.mock("@/models", () => ({ getProxyPoolById: mocks.pool }));
vi.mock("../../src/lib/network/connectionProxy.js", () => ({ resolveConnectionProxyConfig: mocks.resolve }));
vi.mock("../../src/sse/utils/logger.js", () => ({ info: mocks.info, warn: mocks.warn, error: mocks.error }));
vi.mock("open-sse/services/tokenRefresh.js", () => ({
  TOKEN_EXPIRY_BUFFER_MS: 300000,
  getAccessToken: mocks.getAccessToken,
  refreshTokenByProvider: mocks.refreshTokenByProvider,
  formatProviderCredentials: vi.fn(), getAllAccessTokens: vi.fn(),
  getRefreshLeadMs: () => 300000,
}));
vi.mock("open-sse/services/oauthCredentialManager.js", () => ({
  refreshProviderCredentials: mocks.manager, shouldRefreshCredentials: mocks.shouldRefresh,
}));

import * as app from "../../src/sse/services/tokenRefresh.js";

const NOW = Date.UTC(2026, 10, 30, 4, 0, 0);
const PSD = { deviceId: "synthetic-device", proxyPoolId: "synthetic-pool", profileArn: "synthetic-profile" };
const POOL = {
  source: "pool", proxyPoolId: "synthetic-pool", proxyPool: { id: "synthetic-pool", strictProxy: true },
  connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.example.test:8080",
  connectionNoProxy: "localhost", strictProxy: true,
};
const RELAY = {
  source: "cloudflare", proxyPoolId: "synthetic-relay", proxyPool: { id: "synthetic-relay" },
  connectionProxyEnabled: false, connectionProxyUrl: "", connectionNoProxy: "localhost",
  strictProxy: true, vercelRelayUrl: "https://relay.example.test",
};
const LOG = expect.objectContaining({ info: mocks.info, warn: mocks.warn, error: mocks.error });
const creds = (patch = {}) => ({
  connectionId: "synthetic-connection", accessToken: "synthetic-old-access", refreshToken: "synthetic-old-refresh",
  expiresAt: new Date(NOW - 1000).toISOString(), lastRefreshAt: new Date(NOW - 10000).toISOString(),
  providerSpecificData: { ...PSD }, ...patch,
});
const runtimePSD = (data, options) => ({
  ...data,
  connectionProxyEnabled: options.connectionProxyEnabled === true,
  connectionProxyUrl: options.connectionProxyUrl || "", connectionNoProxy: options.connectionNoProxy || "",
  connectionProxyPoolId: options.proxyPoolId || null, vercelRelayUrl: options.vercelRelayUrl || "",
  strictProxy: options.strictProxy === true,
});
let directFetch;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  mocks.latest.mockResolvedValue(null);
  mocks.persist.mockResolvedValue({ id: "synthetic-connection" });
  mocks.resolve.mockReset().mockResolvedValue(POOL);
  mocks.pool.mockReset().mockResolvedValue(null);
  mocks.shouldRefresh.mockReset().mockReturnValue(true);
  mocks.manager.mockReset().mockResolvedValue(null);
  mocks.getAccessToken.mockReset().mockResolvedValue({ accessToken: "synthetic-next-access" });
  mocks.refreshTokenByProvider.mockReset().mockResolvedValue({ accessToken: "synthetic-next-access" });
  directFetch = vi.fn().mockRejectedValue(new Error("Direct credential request forbidden"));
  vi.stubGlobal("fetch", directFetch);
});
afterEach(() => {
  expect(directFetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(["getAccessToken", "refreshTokenByProvider"])("app logger %s", (name) => {
  it("keeps two-argument callers and forwards the complete resolved account proxy with the logger", async () => {
    const credentials = creds();
    const result = await app[name]("kimi", credentials);
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(credentials.providerSpecificData);
    expect(mocks[name]).toHaveBeenCalledExactlyOnceWith("kimi", credentials, LOG, POOL);
    expect(result).toEqual({ accessToken: "synthetic-next-access" });
  });

  it("accepts optional explicit relay options unchanged and does not resolve twice", async () => {
    const credentials = creds();
    await app[name]("kimi", credentials, RELAY);
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks[name]).toHaveBeenCalledExactlyOnceWith("kimi", credentials, LOG, RELAY);
  });

  it("does not refresh when account proxy resolution rejects", async () => {
    mocks.resolve.mockRejectedValueOnce(new Error("Synthetic proxy lookup unavailable"));
    await expect(app[name]("kimi", creds())).rejects.toThrow("Synthetic proxy lookup unavailable");
    expect(mocks[name]).not.toHaveBeenCalled();
  });

  it.each([null, { source: "error", strictProxy: false }])("fails closed for resolver failure payload %j", async (failure) => {
    mocks.resolve.mockResolvedValueOnce(failure);
    await expect(app[name]("kimi", creds())).rejects.toThrow("connection proxy resolution failed");
    expect(mocks[name]).not.toHaveBeenCalled();
  });
});

describe("app proactive refresh proxy contract", () => {
  it("forwards full resolved strict options without mutating or persisting derived account metadata", async () => {
    const credentials = creds();
    const original = structuredClone(credentials);
    mocks.manager.mockResolvedValueOnce({
      accessToken: "synthetic-next-access", refreshToken: "synthetic-next-refresh", idToken: "synthetic-next-id",
      expiresIn: 3600, lastRefreshAt: new Date(NOW).toISOString(),
      providerSpecificData: { profileArn: "synthetic-next-profile", deviceId: "synthetic-next-device" },
    });
    const result = await app.checkAndRefreshToken("kiro", credentials);

    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(credentials.providerSpecificData);
    expect(mocks.manager).toHaveBeenCalledExactlyOnceWith("kiro", credentials, LOG, POOL);
    expect(mocks.persist).toHaveBeenCalledExactlyOnceWith("synthetic-connection", {
      accessToken: "synthetic-next-access", refreshToken: "synthetic-next-refresh", idToken: "synthetic-next-id",
      expiresAt: new Date(NOW + 3600000).toISOString(), expiresIn: 3600, lastRefreshAt: new Date(NOW).toISOString(),
      providerSpecificData: { ...PSD, profileArn: "synthetic-next-profile", deviceId: "synthetic-next-device" },
    });
    expect(result).toMatchObject({
      accessToken: "synthetic-next-access", refreshToken: "synthetic-next-refresh", idToken: "synthetic-next-id",
      expiresAt: new Date(NOW + 3600000).toISOString(),
      providerSpecificData: runtimePSD({ ...PSD, profileArn: "synthetic-next-profile", deviceId: "synthetic-next-device" }, POOL),
    });
    expect(credentials).toEqual(original);
  });

  it("preserves force and optional explicit relay options in the existing options argument", async () => {
    mocks.shouldRefresh.mockReturnValueOnce(false);
    const credentials = creds();
    const result = await app.checkAndRefreshToken("kimi", credentials, { force: true, proxyOptions: RELAY });
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.manager).toHaveBeenCalledExactlyOnceWith("kimi", credentials, LOG, RELAY);
    expect(result.providerSpecificData).toEqual(runtimePSD(PSD, RELAY));
  });

  it("does not resolve or refresh an unchanged token that is not due", async () => {
    mocks.shouldRefresh.mockReturnValueOnce(false);
    const credentials = creds();
    expect(await app.checkAndRefreshToken("kimi", credentials)).toEqual(credentials);
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.manager).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it("fails before refresh or persistence if account proxy resolution rejects", async () => {
    mocks.resolve.mockRejectedValueOnce(new Error("Synthetic proxy lookup unavailable"));
    await expect(app.checkAndRefreshToken("kimi", creds())).rejects.toThrow("Synthetic proxy lookup unavailable");
    expect(mocks.manager).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it.each([null, { source: "error", strictProxy: false }])("fails closed for swallowed resolver error %j", async (failure) => {
    mocks.resolve.mockResolvedValueOnce(failure);
    await expect(app.checkAndRefreshToken("kimi", creds())).rejects.toThrow("connection proxy resolution failed");
    expect(mocks.manager).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it("adopts newer rotated DB tokens and authoritative PSD before resolving and persisting", async () => {
    const stale = creds({ id: "synthetic-connection", connectionId: undefined });
    const latestPSD = { deviceId: "synthetic-latest-device", proxyPoolId: "synthetic-relay", authMethod: "external_idp" };
    const latest = {
      refreshToken: "synthetic-db-refresh", accessToken: "synthetic-db-access", idToken: "synthetic-db-id",
      expiresAt: new Date(NOW + 1000).toISOString(), expiresIn: 1,
      lastRefreshAt: new Date(NOW - 1000).toISOString(), providerSpecificData: latestPSD,
    };
    mocks.latest.mockResolvedValueOnce(latest);
    mocks.resolve.mockResolvedValueOnce(RELAY);
    mocks.manager.mockResolvedValueOnce({
      accessToken: "synthetic-refreshed-access", refreshToken: "synthetic-refreshed-refresh", expiresIn: 7200,
      providerSpecificData: { profileArn: "synthetic-fresh-profile" },
    });

    const result = await app.checkAndRefreshToken("kiro", stale, { force: true });

    expect(mocks.latest).toHaveBeenCalledExactlyOnceWith("synthetic-connection");
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(latestPSD);
    expect(mocks.manager).toHaveBeenCalledExactlyOnceWith("kiro", expect.objectContaining({
      connectionId: "synthetic-connection", refreshToken: latest.refreshToken, accessToken: latest.accessToken,
      idToken: latest.idToken, expiresIn: 1, providerSpecificData: latestPSD,
    }), LOG, RELAY);
    expect(mocks.persist.mock.calls[0][1].providerSpecificData).toEqual({ ...latestPSD, profileArn: "synthetic-fresh-profile" });
    expect(result).toMatchObject({
      refreshToken: "synthetic-refreshed-refresh", idToken: "synthetic-db-id",
      providerSpecificData: runtimePSD({ ...latestPSD, profileArn: "synthetic-fresh-profile" }, RELAY),
    });
  });

  it("adopts newer access/id tokens and PSD even when refresh token did not rotate, without refreshing again", async () => {
    mocks.shouldRefresh.mockReturnValueOnce(false);
    const credentials = creds();
    const latestPSD = { deviceId: "synthetic-latest-device", proxyPoolId: "synthetic-relay" };
    mocks.latest.mockResolvedValueOnce({
      refreshToken: credentials.refreshToken, accessToken: "synthetic-db-access", idToken: "synthetic-db-id",
      expiresAt: new Date(NOW + 3600000).toISOString(), lastRefreshAt: new Date(NOW).toISOString(),
      providerSpecificData: latestPSD,
    });
    mocks.resolve.mockResolvedValueOnce(RELAY);
    const result = await app.checkAndRefreshToken("kimi", credentials);
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(latestPSD);
    expect(mocks.manager).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      accessToken: "synthetic-db-access", idToken: "synthetic-db-id", refreshToken: credentials.refreshToken,
      providerSpecificData: runtimePSD(latestPSD, RELAY),
    });
  });
});

describe("actual account proxy resolver integration with mocked pool storage", () => {
  it.each(["http", "cloudflare"])("forwards actual strict %s pool resolution without leaking credential requests", async (type) => {
    const { resolveConnectionProxyConfig } = await vi.importActual("../../src/lib/network/connectionProxy.js");
    mocks.resolve.mockImplementationOnce(resolveConnectionProxyConfig);
    const pool = {
      id: "synthetic-pool", type, isActive: true, strictProxy: true,
      proxyUrl: type === "http" ? "http://proxy.example.test:8080" : "https://relay.example.test",
      noProxy: "localhost,127.0.0.1",
    };
    mocks.pool.mockResolvedValueOnce(pool);
    await app.checkAndRefreshToken("kimi", creds());
    expect(mocks.pool).toHaveBeenCalledExactlyOnceWith("synthetic-pool");
    expect(mocks.manager).toHaveBeenCalledExactlyOnceWith("kimi", expect.any(Object), LOG, expect.objectContaining({
      source: type === "http" ? "pool" : "cloudflare", proxyPoolId: "synthetic-pool", proxyPool: pool,
      connectionProxyEnabled: type === "http", connectionProxyUrl: type === "http" ? pool.proxyUrl : "",
      connectionNoProxy: pool.noProxy, strictProxy: true,
      ...(type === "cloudflare" ? { vercelRelayUrl: pool.proxyUrl } : {}),
    }));
  });

  it("preserves strict failure flags from an inactive pool instead of clearing them", async () => {
    const { resolveConnectionProxyConfig } = await vi.importActual("../../src/lib/network/connectionProxy.js");
    mocks.resolve.mockImplementationOnce(resolveConnectionProxyConfig);
    mocks.pool.mockResolvedValueOnce({ isActive: false, strictProxy: true, proxyUrl: "http://proxy.example.test" });
    await app.checkAndRefreshToken("kimi", creds());
    expect(mocks.manager.mock.calls[0][3]).toMatchObject({ source: "none", strictProxy: true, connectionProxyEnabled: false });
  });

  it("rejects the actual resolver's swallowed pool-storage failure before refresh", async () => {
    const { resolveConnectionProxyConfig } = await vi.importActual("../../src/lib/network/connectionProxy.js");
    mocks.resolve.mockImplementationOnce(resolveConnectionProxyConfig);
    mocks.pool.mockRejectedValueOnce(new Error("Synthetic pool store failure"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(app.checkAndRefreshToken("kimi", creds())).rejects.toThrow("connection proxy resolution failed");
    expect(mocks.manager).not.toHaveBeenCalled();
    expect(mocks.persist).not.toHaveBeenCalled();
  });
});
