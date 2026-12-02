// Guards the refactored USAGE_HANDLERS dispatch: unsupported → message, supported → routed.
import { describe, it, expect, vi, beforeEach } from "vitest";

// Stub network so handlers don't hit real APIs; each call resolves an empty 200.
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => "{}",
  })),
}));

const load = () => import("../../open-sse/services/usage.js");
const SUPPORTED = [
  "glm", "glm-cn", "workbuddy", "workbuddy-ai", "autoclaw", "kiro", "codex",
  "kimi", "kimi-coding", "opencode-go", "opencode-zen", "ollama",
];

// The first case imports the usage-provider graph, which exceeds the 5s default under
// full-suite load (it passes in isolation).
describe("usage dispatch", { timeout: 20_000 }, () => {
  beforeEach(() => vi.clearAllMocks());

  it("unsupported provider → not-implemented message", async () => {
    const { getUsageForProvider } = await load();
    const res = await getUsageForProvider({ provider: "totally-unknown" });
    expect(res).toEqual({ message: "Usage API not implemented for totally-unknown" });
  });

  it("every supported provider routes to its handler (no fallback message)", async () => {
    const { getUsageForProvider } = await load();
    for (const provider of SUPPORTED) {
      const res = await getUsageForProvider({ provider, accessToken: "t", apiKey: "k" });
      // Routed handler must return an object and never the unsupported fallback
      expect(res, `${provider} routed`).toBeTypeOf("object");
      expect(res?.message).not.toBe(`Usage API not implemented for ${provider}`);
    }
  });
});

 it("dispatches Codex quota with the account and the same proxy options", async () => {
   const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
   proxyAwareFetch.mockResolvedValueOnce(Response.json({
     plan_type: "plus", rate_limit: { primary_window: { used_percent: 12 } },
     code_review_rate_limit: { secondary_window: { used_percent: 30 } },
     rate_limit_reset_credits: { available_count: 2 },
   }));
   const { getUsageForProvider } = await load();
   const proxy = { strictProxy: true };
   const result = await getUsageForProvider({
     provider: "codex", accessToken: "mock", providerSpecificData: { chatgptAccountId: "mock-account" },
   }, proxy);
   expect(result).toMatchObject({ plan: "plus", resetCredits: { availableCount: 2 }, quotas: {
     session: { used: 12 }, review_weekly: { used: 30 },
   }});
   expect(proxyAwareFetch).toHaveBeenLastCalledWith("https://chatgpt.com/backend-api/wham/usage", expect.objectContaining({
     headers: expect.objectContaining({ "ChatGPT-Account-ID": "mock-account" }),
   }), proxy);
 });
