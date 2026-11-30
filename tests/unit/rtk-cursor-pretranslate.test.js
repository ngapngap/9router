import { describe, it, expect } from "vitest";
import { compressMessages, formatRtkLog } from "../../open-sse/rtk/index.js";

// The Cursor provider integration and external Headroom are retired, while the
// shared legacy Cursor format path remains. These tests keep RTK pure-filter
// behavior independent of provider membership and preserve tool metadata.
function makeLongDiff() {
  const lines = ["diff --git a/foo.js b/foo.js", "index abc..def 100644", "--- a/foo.js", "+++ b/foo.js", "@@ -1,3 +1,200 @@"];
  for (let i = 0; i < 200; i++) lines.push(`+added line ${i} UNIQUE_PADDING_${i} ${"x".repeat(20)}`);
  return lines.join("\n");
}

describe("RTK pure tool-result filters", () => {
  it("compresses long OpenAI tool diffs without rewriting roles or call IDs", () => {
    const diff = makeLongDiff();
    const assistant = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"git diff"}' } }] };
    const body = { messages: [assistant, { role: "tool", tool_call_id: "call_1", content: diff }] };
    const stats = compressMessages(body, true);
    expect(body.messages[0]).toEqual(assistant);
    expect(body.messages[1]).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(body.messages[1].content).toContain("lines truncated");
    expect(body.messages[1].content).not.toContain("UNIQUE_PADDING_150");
    expect(body.messages[1].content.length).toBeLessThan(diff.length);
    expect(stats.hits).toContainEqual(expect.objectContaining({ shape: "openai-tool" }));
    expect(formatRtkLog(stats)).toMatch(/RTK.*saved/);
  });

  it("does not alter messages when disabled", () => {
    const body = { messages: [{ role: "tool", tool_call_id: "call_1", content: makeLongDiff() }] };
    const original = structuredClone(body);
    expect(compressMessages(body, false)).toBeNull();
    expect(body).toEqual(original);
  });

  it("preserves error traces while compressing a neighboring successful tool result", () => {
    const diff = makeLongDiff();
    const error = { type: "tool_result", tool_use_id: "call_error", is_error: true, content: diff };
    const body = { messages: [{ role: "user", content: [error, { type: "tool_result", tool_use_id: "call_ok", content: diff }] }] };
    compressMessages(body, true);
    expect(body.messages[0].content[0]).toEqual(error);
    expect(body.messages[0].content[0].content).toBe(diff);
    expect(body.messages[0].content[1].content.length).toBeLessThan(diff.length);
  });

  it("does not grow short, unrecognized or ordinary user content", () => {
    const body = { messages: [{ role: "tool", content: "ok" }, { role: "user", content: makeLongDiff() }] };
    const original = structuredClone(body);
    const stats = compressMessages(body, true);
    expect(body).toEqual(original);
    expect(stats.hits).toEqual([]);
    expect(formatRtkLog(stats)).toBeNull();
  });
});
