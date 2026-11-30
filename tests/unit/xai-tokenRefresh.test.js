import { describe, it, expect } from "vitest";

// Preserve generic credential-wrapper guards with a retained provider fixture.
// Actual refresh protocols are covered by the retained provider-specific suites.
describe("retained token-refresh wrapper", () => {
  it("loads credential and refresh dispatch helpers", async () => {
    const mod = await import("../../open-sse/services/tokenRefresh.js");
    expect(typeof mod.refreshTokenByProvider).toBe("function");
    expect(typeof mod.formatProviderCredentials).toBe("function");
  });

  it("preserves the default credential shape for a retained provider", async () => {
    const mod = await import("../../open-sse/services/tokenRefresh.js");
    const out = mod.formatProviderCredentials(
      "ollama",
      { apiKey: "k", accessToken: "t", refreshToken: "r" },
      null
    );
    expect(out).toEqual({ apiKey: "k", accessToken: "t", refreshToken: "r" });
  });

  it("returns null before dispatch when the refresh token is missing", async () => {
    const mod = await import("../../open-sse/services/tokenRefresh.js");
    const out = await mod.refreshTokenByProvider("kimi", { refreshToken: "" }, null);
    expect(out).toBeNull();
  });
});
