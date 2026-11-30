import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveProviderAlias, parseModel as parseCore } from "../../open-sse/services/model.js";

const originalDataDir = process.env.DATA_DIR;

async function setupDb() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-model-routing-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();

  const { createProviderNode } = await import("@/models/index.js");
  const { getModelInfo } = await import("@/sse/services/model.js");

  return {
    createProviderNode,
    getModelInfo,
    cleanup() {
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

describe("model routing", () => {
  let cleanup = () => {};

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    cleanup();
    cleanup = () => {};
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("resolves retained aliases and leaves prototype names as strings", () => {
    expect(resolveProviderAlias("kr")).toBe("kiro");
    expect(resolveProviderAlias("ocg")).toBe("opencode-go");
    expect(resolveProviderAlias("constructor")).toBe("constructor");
    expect(resolveProviderAlias("__proto__")).toBe("__proto__");
    expect(parseCore("constructor/model")).toMatchObject({ provider: "constructor", model: "model" });
    expect(parseCore("__proto__/model")).toMatchObject({ provider: "__proto__", model: "model" });
  });
  it("keeps built-in provider aliases ahead of compatible node prefixes", async () => {
    const ctx = await setupDb();
    cleanup = ctx.cleanup;

    await ctx.createProviderNode({
      id: "openai-compatible-chat-test",
      type: "openai-compatible",
      name: "Compatible Kiro Alias Collision",
      prefix: "kr",
      apiType: "chat",
      baseUrl: "https://compatible.test/v1",
    });

    await expect(ctx.getModelInfo("kr/gpt-5.6-sol"))
      .resolves.toEqual({
        provider: "kiro",
        model: "gpt-5.6-sol",
      });
  });

  it("still routes non-reserved compatible node prefixes", async () => {
    const ctx = await setupDb();
    cleanup = ctx.cleanup;

    await ctx.createProviderNode({
      id: "openai-compatible-chat-test",
      type: "openai-compatible",
      name: "Compatible OCT",
      prefix: "oct",
      apiType: "chat",
      baseUrl: "https://compatible.test/v1",
    });

    await expect(ctx.getModelInfo("oct/gpt-5.6-sol"))
      .resolves.toEqual({
        provider: "openai-compatible-chat-test",
        model: "gpt-5.6-sol",
      });
  });
});
