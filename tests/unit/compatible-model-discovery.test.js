import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverCompatibleModels } from "../../src/lib/network/compatibleModelDiscovery.js";

beforeEach(() => {
  vi.stubEnv("PORT", "20128");
  vi.stubEnv("BASE_URL", "https://gateway.invalid/gateway/v1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://localhost:20128");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("compatible model discovery", () => {
  it.each([
    "http://localhost:20128/v1/models",
    "http://127.1:20128/api/v1/models",
    "http://[::1]:20128/v1/v1/models",
    "http://[::ffff:127.0.0.1]:20128/v1/models",
    "https://GATEWAY.invalid.:443/gateway/v1/models?ignored=yes",
    "https://gateway.invalid/api/v1/models/",
  ])("skips a known local endpoint without dialing %s", async (target) => {
    const fetchModels = vi.fn();
    expect(await discoverCompatibleModels(target, fetchModels)).toEqual([]);
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it.each([
    "http://localhost:20129/v1/models",
    "https://gateway.invalid/a-different-service/v1/models",
    "https://remote.invalid/v1/models",
  ])("preserves a remote or separate local service at %s", async (target) => {
    const fetchModels = vi.fn().mockResolvedValue(["remote-model"]);
    expect(await discoverCompatibleModels(target, fetchModels)).toEqual(["remote-model"]);
    expect(fetchModels).toHaveBeenCalledTimes(1);
  });

  it("cuts a reentrant normalized target and keeps unrelated discovery working", async () => {
    const nestedFetch = vi.fn();
    const result = await discoverCompatibleModels("https://alias.invalid/v1/models", async () => {
      expect(await discoverCompatibleModels("https://ALIAS.invalid.:443/v1/models/?changed=yes", nestedFetch)).toEqual([]);
      return discoverCompatibleModels("https://other.invalid/v1/models", async () => ["other"]);
    });
    expect(result).toEqual(["other"]);
    expect(nestedFetch).not.toHaveBeenCalled();
    expect(await discoverCompatibleModels("https://alias.invalid/v1/models", async () => ["recovered"])).toEqual(["recovered"]);
  });

  it("bounds caller wait and keeps a lease until an abort-ignoring operation actually settles", async () => {
    vi.useFakeTimers();
    const target = "https://pending.invalid/v1/models";
    let finish;
    let probeSignal;
    const inProgress = new Promise((resolve) => { finish = resolve; });
    const pending = discoverCompatibleModels(target, (signal) => {
      probeSignal = signal;
      return inProgress;
    });
    try {
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toEqual([]);
      expect(probeSignal.aborted).toBe(true);
      const retry = vi.fn();
      expect(await discoverCompatibleModels(target, retry)).toEqual([]);
      expect(retry).not.toHaveBeenCalled();
    } finally {
      finish(["late"]);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(await discoverCompatibleModels(target, async () => ["recovered"])).toEqual(["recovered"]);
  });

  it("bounds process-wide occupancy even for distinct unresolved targets", async () => {
    let finish;
    const inProgress = new Promise((resolve) => { finish = resolve; });
    const probes = Array.from({ length: 32 }, (_, index) =>
      discoverCompatibleModels(`https://remote-${index}.invalid/v1/models`, () => inProgress));
    try {
      const overCapacity = vi.fn();
      expect(await discoverCompatibleModels("https://overflow.invalid/v1/models", overCapacity)).toEqual([]);
      expect(overCapacity).not.toHaveBeenCalled();
    } finally {
      finish([]);
      await Promise.all(probes);
    }
  });
});
