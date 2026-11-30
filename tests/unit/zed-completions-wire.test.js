// The Zed executor/catalog enum is retired. Its mixed suite still owns this
// shared-translator invariant: native Gemini retains its safetySettings.
import { describe, it, expect } from "vitest";
import { openaiToGeminiRequest } from "open-sse/translator/request/openai-to-gemini.js";

describe("shared Gemini safety settings", () => {
  it("keeps safetySettings on the native Gemini translation", () => {
    const original = { messages: [{ role: "user", content: "hi" }] };
    const translated = openaiToGeminiRequest("gemini-fixture", original, true);
    expect(translated).toHaveProperty("safetySettings");
    expect(Array.isArray(translated.safetySettings)).toBe(true);
    expect(translated.safetySettings.length).toBeGreaterThan(0);
    expect(original).not.toHaveProperty("safetySettings");
  });
});
