import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getWorkBuddyUsage, getWorkBuddyAiUsage } from "../../open-sse/services/usage/workbuddy.js";

const providers = [
  { id: "workbuddy", name: "WorkBuddy", usage: getWorkBuddyUsage, domain: "copilot.tencent.com" },
  { id: "workbuddy-ai", name: "WorkBuddy AI", usage: getWorkBuddyAiUsage, domain: "www.workbuddy.ai" },
];
const proxyOptions = {
  connectionProxyEnabled: true,
  connectionProxyUrl: "http://proxy-user:proxy-password@proxy.invalid:8080",
  connectionNoProxy: "localhost",
  strictProxy: true,
  proxyPoolId: "required-pool",
  vercelRelayUrl: "https://relay.invalid/proxy",
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});
const billing = (Accounts) => json({ code: 0, data: { Response: { Data: { Accounts } } } });
const date = (value) => new Date(value).getTime();

beforeEach(() => {
  vi.resetAllMocks();
  // A transport regression must never make a real request or bypass the proxy.
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Direct fetch is forbidden in this test"); }));
});
afterEach(() => vi.unstubAllGlobals());

describe.each(providers)("retained $id quota transport", ({ id, name, usage, domain }) => {
  it("uses its own registry billing endpoint, WorkBuddy channel headers, uid and complete proxy policy", async () => {
    proxyAwareFetch.mockResolvedValueOnce(billing([]));
    const result = await usage("oauth-access", "fallback-key", { uid: "account-uid" }, proxyOptions);

    expect(result).toEqual({ message: `${name} connected. No credit package found.` });
    expect(PROVIDERS["codebuddy-cn"]).toBeUndefined();
    expect(PROVIDERS["codebuddy-intl"]).toBeUndefined();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    const [url, options, policy] = proxyAwareFetch.mock.calls[0];
    expect(url).toBe(`https://${domain}/v2/billing/meter/get-user-resource`);
    expect(url).toBe(PROVIDERS[id].usage.url);
    expect(options).toMatchObject({
      method: "POST",
      body: "{}",
      headers: {
        ...PROVIDERS[id].headers,
        "User-Agent": "WorkBuddy/5.5.6",
        "X-Domain": domain,
        "X-IDE-Type": "WorkBuddy",
        "X-IDE-Name": "WorkBuddy",
        "X-User-Id": "account-uid",
        Authorization: "Bearer oauth-access",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });
    expect(policy).toBe(proxyOptions);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("supports the existing API-key fallback and never invents a uid", async () => {
    proxyAwareFetch.mockResolvedValueOnce(billing([]));
    await usage(null, "saved-key", undefined);
    const [, options, policy] = proxyAwareFetch.mock.calls[0];
    expect(options.headers.Authorization).toBe("Bearer saved-key");
    expect(options.headers).not.toHaveProperty("X-User-Id");
    expect(policy).toBeNull();
  });

  it("does not fetch without a credential", async () => {
    expect(await usage(null, null, { uid: "not-a-token" }, proxyOptions)).toEqual({
      message: `${name} credential not available.`,
    });
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

  it.each([401, 403])("returns a safe retained-provider auth message for HTTP %s", async (status) => {
    const body = { error: "oauth-access fallback-key proxy-password" };
    proxyAwareFetch.mockResolvedValueOnce(json(body, status));
    const result = await usage("oauth-access", "fallback-key", {}, proxyOptions);
    expect(result).toEqual({ message: `${name} credential invalid or expired.` });
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("does not reflect non-auth upstream error bodies", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ message: "Bearer oauth-access proxy-password" }, 503));
    expect(await usage("oauth-access", null, {}, proxyOptions)).toEqual({
      message: `${name} quota API error (503).`,
    });
  });

  it("does not reflect application rejection messages containing credentials", async () => {
    proxyAwareFetch.mockResolvedValueOnce(json({ code: 11128, msg: "Bearer oauth-access proxy-password" }));
    expect(await usage("oauth-access", null, {}, proxyOptions)).toEqual({
      message: `${name} quota request rejected.`,
    });
  });

  it("fails closed on proxy errors without retrying directly or logging credentials", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      proxyAwareFetch.mockRejectedValueOnce(new Error("strict proxy failed: Bearer oauth-access http://proxy-user:proxy-password@proxy.invalid"));
      expect(await usage("oauth-access", null, { uid: "account-uid" }, proxyOptions)).toEqual({
        message: `${name} quota request failed.`,
      });
      expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
      expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
      expect(warnLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
    }
  });

  it("does not reflect malformed JSON parser errors", async () => {
    proxyAwareFetch.mockResolvedValueOnce({
      status: 200,
      ok: true,
      json: async () => { throw new Error("Unexpected token in oauth-access"); },
    });
    expect(await usage("oauth-access", null, {}, proxyOptions)).toEqual({
      message: `${name} quota request failed.`,
    });
  });

  it("uses exact cycle balances for refills and lifetime balances for expiry-sorted bonus packs", async () => {
    proxyAwareFetch.mockResolvedValueOnce(billing([
      {
        CycleStartTime: date("2026-12-01T00:00:00Z"),
        CycleEndTime: date("2026-12-20T00:00:00Z"),
        DeductionEndTime: date("2026-12-20T00:00:00Z"),
        CapacityUsedPrecise: "12.25", CapacityUsed: 99,
        CapacitySizePrecise: "100.5", CapacitySize: 999,
        CycleCapacityUsed: 500, CycleCapacitySize: 9999,
      },
      {
        PackageName: "Retained desktop plan",
        CycleStartTime: date("2026-12-01T00:00:00Z"),
        CycleEndTime: date("2027-01-01T00:00:00Z"),
        DeductionEndTime: date("2027-12-01T00:00:00Z"),
        CycleCapacityUsedPrecise: "6.54", CycleCapacityUsed: 66,
        CycleCapacitySizePrecise: "500.75", CycleCapacitySize: 555,
        CapacityUsed: 9999, CapacitySize: 99999,
      },
      {
        CycleStartTime: date("2026-12-01T00:00:00Z"),
        CycleEndTime: date("2026-12-10T00:00:00Z"),
        DeductionEndTime: date("2026-12-10T00:00:00Z"),
        CapacityUsed: 2, CapacitySize: 25,
        CycleCapacityUsed: 900, CycleCapacitySize: 999,
      },
    ]));
    expect(await usage("oauth-access", null, { uid: "account-uid" }, proxyOptions)).toEqual({
      plan: "Retained desktop plan",
      quotas: {
        Monthly: { used: 6.54, total: 500.75, resetAt: "2027-01-01T00:00:00.000Z", unlimited: false, recurring: true },
        "Bonus Pack 1": { used: 2, total: 25, resetAt: "2026-12-10T00:00:00.000Z", unlimited: false, recurring: false },
        "Bonus Pack 2": { used: 12.25, total: 100.5, resetAt: "2026-12-20T00:00:00.000Z", unlimited: false, recurring: false },
      },
    });
  });

  it("retains cadence numbering and recognizes second-based deduction timestamps", async () => {
    const refill = (start, end, used) => ({
      SubProductName: "Recurring credits",
      CycleStartTime: date(start) / 1000,
      CycleEndTime: date(end) / 1000,
      DeductionEndTime: date("2027-12-31T00:00:00Z") / 1000,
      CycleCapacityUsed: used,
      CycleCapacitySize: 100,
      CapacityUsed: 999,
      CapacitySize: 9999,
    });
    proxyAwareFetch.mockResolvedValueOnce(billing([
      refill("2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z", 3),
      refill("2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z", 2),
      refill("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", 1),
      refill("2027-01-01T00:00:00Z", "2027-02-01T00:00:00Z", 4),
    ]));
    const result = await usage("oauth-access", null, {}, proxyOptions);
    expect(result.plan).toBe("Recurring credits");
    expect(Object.keys(result.quotas)).toEqual(["Daily", "Weekly", "Monthly", "Monthly 2"]);
    expect(Object.values(result.quotas).map(({ used, total, recurring }) => ({ used, total, recurring }))).toEqual([
      { used: 1, total: 100, recurring: true },
      { used: 2, total: 100, recurring: true },
      { used: 3, total: 100, recurring: true },
      { used: 4, total: 100, recurring: true },
    ]);
  });
});
