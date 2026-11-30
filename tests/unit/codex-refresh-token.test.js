/**
 * Retained OAuth early-refresh configuration.
 * This former Codex suite keeps the Kimi alias and generic fallback guards;
 * removed Codex/Claude/iflow/Antigravity refresh protocols are no longer fixtures.
 */
import { describe, it, expect } from "vitest";

describe("getRefreshLeadMs (retained early-refresh config)", () => {
  it("returns the Kimi lead time for canonical and legacy provider IDs", async () => {
    const { getRefreshLeadMs } = await import("../../open-sse/services/tokenRefresh.js");

    expect(getRefreshLeadMs("kimi")).toBe(5 * 60 * 1000);
    expect(getRefreshLeadMs("kimi-coding")).toBe(5 * 60 * 1000);
  });

  it("falls back to the default buffer for unknown and non-OAuth providers", async () => {
    const { getRefreshLeadMs, TOKEN_EXPIRY_BUFFER_MS } = await import("../../open-sse/services/tokenRefresh.js");

    expect(getRefreshLeadMs("unknown-provider")).toBe(TOKEN_EXPIRY_BUFFER_MS);
    expect(getRefreshLeadMs("ollama")).toBe(TOKEN_EXPIRY_BUFFER_MS);
  });
});
