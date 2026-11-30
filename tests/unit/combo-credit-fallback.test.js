import { describe, expect, it, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

// A plain validation 400 advances the combo too, but must not cool down a
// healthy account. This behavior predates the slim changes (5cdcddf5).
describe("combo credit fallback", () => {
  it.each([
    ["You have insufficient credits to make this request.", false],
    ["Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.", false],
    ["Bad request", true],
  ])("advances after a 400 response: %s", async (message, requestScoped) => {
    const body = { messages: [{ role: "user", content: "Hello" }] };
    const models = ["openrouter/deepseek/deepseek-v4-pro", "kiro/claude-sonnet-4.6"];
    const classification = checkFallbackError(400, message, 0, "openrouter");
    expect(classification.requestScoped === true).toBe(requestScoped);
    if (requestScoped) {
      expect(classification.shouldFallback).toBe(false);
      expect(classification.cooldownMs).toBe(0);
    } else {
      expect(classification.shouldFallback).toBe(true);
    }
    const failure = Response.json({ error: { message } }, { status: 400 });
    const success = Response.json({ choices: [{ message: { content: "Hello" } }] });
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(success);

    const response = await handleComboChat({
      body, models, handleSingleModel,
      log: { info: vi.fn(), warn: vi.fn() },
      comboName: "credit-fallback", comboStrategy: "fallback",
    });

    expect(response).toBe(success);
    expect(handleSingleModel.mock.calls).toEqual(models.map((model) => [body, model]));
  });
});
