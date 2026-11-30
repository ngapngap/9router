import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(() => { throw new Error("Unexpected proxy transport in isolated retained-provider test"); }),
}));

const NOW = Date.UTC(2026, 10, 30, 2, 0, 0);
const APP_ID = "100003";
const APP_KEY = "38d2391985e2369a5fb8227d8e6cd5e5";
const jwt = (payload) => `test.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
const refreshToken = jwt({ device_id: "test-device", source_id: "autoclaw" });
const nextAccessToken = jwt({ exp: NOW / 1000 + 7200 });

let fetchMock;
let log;

function respond(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function autoClawSuccess() {
  return respond({
    code: 0,
    data: { access_token: `Bearer ${nextAccessToken}`, refresh_token: "Bearer rotated-autoclaw" },
  });
}

function workBuddySuccess(extra = {}) {
  return respond({
    code: 0,
    data: { accessToken: "next-access", refreshToken: "rotated-refresh", expiresIn: 7200, ...extra },
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  fetchMock = vi.fn().mockRejectedValue(new Error("Unexpected fetch in isolated refresh test"));
  vi.stubGlobal("fetch", fetchMock);
  log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const retainedProviders = [
  { provider: "autoclaw", host: "autoglm-api.autoglm.ai", token: refreshToken },
  { provider: "workbuddy", host: "copilot.tencent.com", token: "workbuddy-refresh" },
  { provider: "workbuddy-ai", host: "www.workbuddy.ai", token: "workbuddy-ai-refresh" },
];

describe.each(["getAccessToken", "refreshTokenByProvider"])("%s retained providers", (entrypoint) => {
  it.each(retainedProviders)("$provider reaches its own refresh endpoint and maps tokens", async ({ provider, host, token }) => {
    const { [entrypoint]: refresh } = await import("../../open-sse/services/tokenRefresh.js");
    fetchMock.mockResolvedValueOnce(provider === "autoclaw" ? autoClawSuccess() : workBuddySuccess());

    const result = await refresh(provider, { refreshToken: token, accessToken: "Bearer old-access" }, log);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://${host}${provider === "autoclaw" ? "/userapi/v1/refresh" : "/v2/plugin/auth/token/refresh"}`);
    expect(init.method).toBe("POST");
    if (provider === "autoclaw") {
      const timestamp = String(NOW / 1000);
      expect(init.headers).toMatchObject({
        "User-Agent": "AutoClaw/1.18.5 (win32)",
        "X-Tm": "win",
        "X-Harness-Type": "zcode",
        "X-Auth-Appid": APP_ID,
        "X-Auth-TimeStamp": timestamp,
        "X-Auth-Sign": createHash("md5").update(`${APP_ID}&${timestamp}&${APP_KEY}`).digest("hex"),
        authorization: "Bearer old-access",
      });
      expect(init.headers["X-Trace-Id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(JSON.parse(init.body)).toEqual({ source_id: "autoclaw", device_id: "test-device", refresh_token: token });
      expect(result).toEqual({ accessToken: nextAccessToken, refreshToken: "rotated-autoclaw", expiresAt: NOW + 6600000 });
    } else {
      expect(init.headers).toEqual({
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "WorkBuddy/5.5.6",
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": host,
        "X-Refresh-Token": token,
        "X-Auth-Refresh-Source": "plugin",
        "X-Product": "SaaS",
      });
      expect(init.body).toBe("{}");
      expect(result).toEqual({ accessToken: "next-access", refreshToken: "rotated-refresh", expiresIn: 7200 });
    }
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe("AutoClaw refresh compatibility", () => {
  it("keeps SMS sessions on the CN-first host and the explicit CN client fingerprint", async () => {
    const { refreshAutoClawToken } = await import("../../open-sse/services/tokenRefresh/providers.js");
    const smsToken = jwt({ device_id: "sms-device", source_id: "agent" });
    fetchMock.mockResolvedValueOnce(autoClawSuccess());

    await refreshAutoClawToken(smsToken, log, true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://autoglm-api.zhipuai.cn/userapi/v1/refresh");
    expect(init.headers).toMatchObject({ "User-Agent": "AutoClaw/2.1.0 (win32)", "X-Version": "2.1.0" });
    expect(init.headers).not.toHaveProperty("authorization");
    expect(JSON.parse(init.body).device_id).toBe("sms-device");
  });

  it("falls back to agent-refresh when upstream requests it", async () => {
    const { refreshAutoClawToken } = await import("../../open-sse/services/tokenRefresh/providers.js");
    fetchMock.mockResolvedValueOnce(respond({ code: 400002 })).mockResolvedValueOnce(autoClawSuccess());

    const result = await refreshAutoClawToken(refreshToken, log);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://autoglm-api.autoglm.ai/userapi/v1/refresh",
      "https://autoglm-api.autoglm.ai/userapi/v1/agent-refresh",
    ]);
    expect(result.accessToken).toBe(nextAccessToken);
  });

  it("keeps the old refresh token and five-hour expiry fallback when not returned", async () => {
    const { refreshAutoClawToken } = await import("../../open-sse/services/tokenRefresh/providers.js");
    fetchMock.mockResolvedValueOnce(respond({ code: 0, data: { access_token: "unstructured-test-access" } }));

    expect(await refreshAutoClawToken(refreshToken, log)).toEqual({
      accessToken: "unstructured-test-access", refreshToken, expiresAt: NOW + 5 * 3600 * 1000,
    });
  });
});

describe("WorkBuddy refresh compatibility", () => {
  const providers = retainedProviders.filter(({ provider }) => provider !== "autoclaw");

  it.each(providers)("$provider keeps the old token when no rotated refresh token is returned", async ({ provider, token }) => {
    const { refreshTokenByProvider } = await import("../../open-sse/services/tokenRefresh.js");
    fetchMock.mockResolvedValueOnce(workBuddySuccess({ refreshToken: "" }));
    expect(await refreshTokenByProvider(provider, { refreshToken: token }, log)).toEqual({
      accessToken: "next-access", refreshToken: token, expiresIn: 7200,
    });
  });

  it.each(providers)("$provider returns null on HTTP rejection", async ({ provider, token }) => {
    const { refreshTokenByProvider } = await import("../../open-sse/services/tokenRefresh.js");
    fetchMock.mockResolvedValueOnce(respond({ error: "invalid_grant" }, 401));
    expect(await refreshTokenByProvider(provider, { refreshToken: token }, log)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalled();
  });

  it.each(providers)("$provider returns null on provider-level rejection", async ({ provider, token }) => {
    const { refreshTokenByProvider } = await import("../../open-sse/services/tokenRefresh.js");
    fetchMock.mockResolvedValueOnce(respond({ code: 11217, msg: "test rejection" }));
    expect(await refreshTokenByProvider(provider, { refreshToken: token }, log)).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });

  it("deduplicates within each retained provider without sharing tokens between CN and intl", async () => {
    const { refreshTokenByProvider } = await import("../../open-sse/services/tokenRefresh.js");
    fetchMock.mockImplementation(async (url) => workBuddySuccess({ accessToken: new URL(url).host }));
    const refresh = (provider) => refreshTokenByProvider(provider, { refreshToken: "same-test-token" }, log);

    const [cn, cnAgain, intl, intlAgain] = await Promise.all([
      refresh("workbuddy"), refresh("workbuddy"), refresh("workbuddy-ai"), refresh("workbuddy-ai"),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cn.accessToken).toBe("copilot.tencent.com");
    expect(intl.accessToken).toBe("www.workbuddy.ai");
    expect(cnAgain).toEqual(cn);
    expect(intlAgain).toEqual(intl);
    expect(log.info.mock.calls.some(([, message]) => message === "Reusing in-flight refresh for workbuddy")).toBe(true);
    expect(log.info.mock.calls.some(([, message]) => message === "Reusing in-flight refresh for workbuddy-ai")).toBe(true);
  });
});

describe("empty refresh tokens", () => {
  it.each(retainedProviders)("$provider does not fetch without a token", async ({ provider }) => {
    const { refreshTokenByProvider } = await import("../../open-sse/services/tokenRefresh.js");
    expect(await refreshTokenByProvider(provider, {}, log)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
