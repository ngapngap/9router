import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setImmediate as nextTurn } from "node:timers/promises";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  dispatchers: new Map(),
  closeFailure: false,
}));

vi.mock("../../open-sse/config/runtimeConfig.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, MEMORY_CONFIG: { ...actual.MEMORY_CONFIG, proxyDispatchersMaxSize: 1 } };
});
vi.mock("undici", () => ({
  Agent: class {},
  ProxyAgent: class {
    constructor({ uri }) {
      const dispatcher = {
        uri,
        inFlight: new Set(),
        close: vi.fn(async () => {
          if (mocks.closeFailure) throw new Error("mock graceful close rejection");
          await Promise.all(dispatcher.inFlight);
        }),
        destroy: vi.fn(),
      };
      mocks.create(uri);
      mocks.dispatchers.set(uri, dispatcher);
      return dispatcher;
    }
  },
}));

const fetchMock = vi.fn();
const request = (proxyAwareFetch, proxy) => proxyAwareFetch("https://api.invalid/test", {}, {
  enabled: true, url: proxy, strictProxy: true,
});
const firstProxy = "http://first.invalid:8080";
const nextProxy = "http://next.invalid:8080";

beforeEach(() => {
  vi.resetModules();
  fetchMock.mockReset().mockImplementation(async () => new Response());
  mocks.create.mockClear();
  mocks.dispatchers.clear();
  mocks.closeFailure = false;
  vi.stubGlobal("fetch", fetchMock);
});
afterAll(() => vi.unstubAllGlobals());

describe("proxy dispatcher eviction", () => {
  it("drains the evicted dispatcher exactly once without delaying the replacement or destroying in-flight work", async () => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    fetchMock.mockImplementationOnce(async (_url, { dispatcher }) => {
      dispatcher.inFlight.add(finish.promise);
      started.resolve();
      await finish.promise;
      dispatcher.inFlight.delete(finish.promise);
      return new Response("original response");
    });
    const first = request(proxyAwareFetch, firstProxy);
    await started.promise;
    const evicted = mocks.dispatchers.get(firstProxy);

    expect((await request(proxyAwareFetch, nextProxy)).ok).toBe(true);
    expect((await request(proxyAwareFetch, nextProxy)).ok).toBe(true);
    await nextTurn();
    expect(evicted.close).toHaveBeenCalledTimes(1);
    expect(evicted.destroy).not.toHaveBeenCalled();
    expect(evicted.inFlight.size).toBe(1);
    expect(mocks.create.mock.calls).toEqual([[firstProxy], [nextProxy]]);

    finish.resolve();
    expect(await (await first).text()).toBe("original response");
    await evicted.close.mock.results[0].value;
    expect(evicted.inFlight.size).toBe(0);
  });

  it("deduplicates concurrent cache fills and absorbs a rejected graceful close", async () => {
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    await Promise.all([request(proxyAwareFetch, firstProxy), request(proxyAwareFetch, firstProxy)]);
    const evicted = mocks.dispatchers.get(firstProxy);
    mocks.closeFailure = true;

    await Promise.all([request(proxyAwareFetch, nextProxy), request(proxyAwareFetch, nextProxy)]);
    await nextTurn();
    expect(mocks.create.mock.calls).toEqual([[firstProxy], [nextProxy]]);
    expect(evicted.close).toHaveBeenCalledTimes(1);
    expect(evicted.destroy).not.toHaveBeenCalled();
  });
});
