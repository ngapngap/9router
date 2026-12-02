// A required but unresolved proxy must never fall through to direct egress.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/models", () => ({
  getProxyPoolById: vi.fn(),
}));

const dial = vi.hoisted(() => ({ dns: vi.fn(), net: vi.fn(), https: vi.fn() }));
vi.mock("dns", () => ({ Resolver: dial.dns }));
vi.mock("net", () => ({ connect: dial.net }));
vi.mock("https", () => ({ request: dial.https }));

const nativeFetch = vi.fn(async () => new Response());
const directFetch = vi.fn(async () => new Response());
vi.stubGlobal("fetch", nativeFetch);

const { getProxyPoolById } = await import("@/models");
const { resolveConnectionProxyConfig } = await import("../../src/lib/network/connectionProxy.js");
const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

beforeEach(() => {
  vi.clearAllMocks();
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    vi.stubEnv(name, "");
    vi.stubEnv(name.toLowerCase(), "");
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("strict pool keeps strictProxy when the pool is unusable (#4333)", () => {
  it("keeps strictProxy for an inactive strict pool", async () => {
    getProxyPoolById.mockResolvedValue({
      id: "p1", isActive: false, proxyUrl: "http://127.0.0.1:7890", strictProxy: true,
    });
    const cfg = await resolveConnectionProxyConfig({ proxyPoolId: "p1" });
    expect(cfg.strictProxy).toBe(true);
  });

  it("keeps strictProxy for a strict pool saved without a proxy url", async () => {
    getProxyPoolById.mockResolvedValue({
      id: "p2", isActive: true, proxyUrl: "", strictProxy: true,
    });
    const cfg = await resolveConnectionProxyConfig({ proxyPoolId: "p2" });
    expect(cfg.strictProxy).toBe(true);
  });

  it("still reports strictProxy:false for a non-strict pool", async () => {
    getProxyPoolById.mockResolvedValue({
      id: "p3", isActive: false, proxyUrl: "http://127.0.0.1:7890", strictProxy: false,
    });
    const cfg = await resolveConnectionProxyConfig({ proxyPoolId: "p3" });
    expect(cfg.strictProxy).toBe(false);
  });

  it("still reports strictProxy:false when no pool is assigned", async () => {
    const cfg = await resolveConnectionProxyConfig({});
    expect(cfg.strictProxy).toBe(false);
  });
});

describe("strictProxy refuses a direct connection (#4333)", () => {
  it("throws when a pool is assigned but no proxy url resolved", async () => {
    await expect(
      proxyAwareFetch("https://api.example.com/v1/chat", {}, { proxyPoolId: "p1", strictProxy: true }),
    ).rejects.toThrow(/strictProxy/);
  });

  it("throws when the pool is enabled but carries an empty url", async () => {
    await expect(
      proxyAwareFetch("https://api.example.com/v1/chat", {}, { enabled: true, url: "", strictProxy: true }),
    ).rejects.toThrow(/strictProxy/);
  });

  it("rejects unresolved strict proxy before special-host DNS or any dial", async () => {
    await expect(proxyAwareFetch("https://cloudcode-pa.googleapis.com/v1/test", { directFetch }, {
      proxyPoolId: "required-pool", strictProxy: true,
    })).rejects.toThrow(/strictProxy/);
    expect(dial.dns).not.toHaveBeenCalled();
    expect(dial.net).not.toHaveBeenCalled();
    expect(dial.https).not.toHaveBeenCalled();
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
  });

  it("does not dial a relay or direct transport on explicit resolver errors", async () => {
    await expect(proxyAwareFetch("https://example.invalid/v1/chat", { directFetch }, {
      source: "error", vercelRelayUrl: "https://relay.invalid/",
    })).rejects.toThrow(/policy unavailable/);
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
  });

  it.each([true, false])("permits direct egress with strictProxy=%s and no configured proxy", async (strictProxy) => {
    const response = await proxyAwareFetch("https://example.invalid/v1/chat", { directFetch }, { strictProxy });
    expect(response.ok).toBe(true);
    expect(directFetch).toHaveBeenCalledTimes(1);
  });
});
