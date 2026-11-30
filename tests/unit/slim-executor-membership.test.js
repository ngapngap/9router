import { afterEach, describe, expect, it, vi } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/utils/debugLog.js", () => ({ dbg: vi.fn() }));

import { DefaultExecutor, getExecutor, hasSpecializedExecutor } from "../../open-sse/executors/index.js";
import { getTargetFormat, resolveTransport } from "../../open-sse/services/provider.js";

const specialized = ["autoclaw", "glm", "workbuddy", "workbuddy-ai", "kiro", "opencode", "opencode-go", "opencode-zen"];

afterEach(() => vi.unstubAllGlobals());

describe("executor membership uses only declared own keys", () => {
  it.each(["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "__defineGetter__"])("does not return inherited Object members for %s", (provider) => {
    const fetchTrap = vi.fn(() => { throw new Error("Unexpected network in executor lookup"); });
    vi.stubGlobal("fetch", fetchTrap);
    expect(hasSpecializedExecutor(provider)).toBe(false);
    const executor = getExecutor(provider);
    expect(executor).toBeInstanceOf(DefaultExecutor);
    expect(executor.provider).toBe(provider);
    expect(executor.config).toEqual({});
    expect(getTargetFormat(provider)).toBe("openai");
    expect(resolveTransport(provider, "claude")).toBeNull();
    expect(getExecutor(provider)).toBe(executor);
    expect(fetchTrap).not.toHaveBeenCalled();
  });

  it.each(REGISTRY.map(({ id }) => id))("preserves retained dispatch and caching for %s", (provider) => {
    const executor = getExecutor(provider);
    expect(hasSpecializedExecutor(provider)).toBe(specialized.includes(provider));
    expect(executor.provider).toBe(provider);
    expect(getExecutor(provider)).toBe(executor);
    if (!specialized.includes(provider)) expect(executor).toBeInstanceOf(DefaultExecutor);
  });

  it.each(["openai-compatible-synthetic", "anthropic-compatible-synthetic"])("keeps %s dynamic compatible nodes on DefaultExecutor", (provider) => {
    expect(hasSpecializedExecutor(provider)).toBe(false);
    expect(getExecutor(provider)).toBeInstanceOf(DefaultExecutor);
    expect(getExecutor(provider).provider).toBe(provider);
  });
});
