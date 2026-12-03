import { describe, it, expect, vi } from "vitest";
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";
import { unavailableResponse } from "../../open-sse/utils/error.js";

// Passthrough lane (autoclaw): relay the first upstream `[DONE]`, drop later
// copies, and only synthesize a sentinel at EOF when one is still owed.
const DONE = "data: [DONE]\n\n";
const chunk = (delta, extra = {}) => `data: ${JSON.stringify({
  id: "chatcmpl-x",
  object: "chat.completion.chunk",
  created: 1796200000,
  choices: [{ index: 0, delta, finish_reason: extra.finish_reason ?? null }],
  ...(extra.usage ? { usage: extra.usage } : {}),
})}\n\n`;

const FRAMES = [
  chunk({ role: "assistant", content: "" }),
  chunk({ content: "ok" }),
  chunk({ content: "" }, { finish_reason: "stop", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
  DONE,
];

async function runThrough(frames, onStreamComplete = null) {
  const transform = createPassthroughStreamWithLogger("autoclaw", null, "m", null, null, onStreamComplete);
  const encoder = new TextEncoder();
  const source = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  const reader = source.pipeThrough(transform).getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

describe("passthrough relay close", () => {
  it("emits exactly one [DONE] when upstream sent one", async () => {
    const out = await runThrough(FRAMES);
    expect(out.match(/data: \[DONE\]/g) || []).toHaveLength(1);
    expect(out).toContain('"content":"ok"');
  });

  it("drops a duplicate [DONE] in the same upstream chunk", async () => {
    const prefix = FRAMES.slice(0, 2).join("");
    const firstDone = "data:  [DONE]\r\n\r\n";
    expect(await runThrough([prefix + firstDone + DONE])).toBe(prefix + firstDone);
  });

  it("drops a duplicate [DONE] split across upstream chunks", async () => {
    const prefix = FRAMES.slice(0, 2).join("");
    expect(await runThrough([prefix, DONE, "data:[DO", "NE]\r\n", "\r", "\n"])).toBe(prefix + DONE);
  });

  it("keeps trailing usage and other frames in order after duplicate [DONE]", async () => {
    const prefix = FRAMES.slice(0, 2).join("");
    const usage = { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 };
    const trailer = `data: ${JSON.stringify({
      id: "chatcmpl-x", object: "chat.completion.chunk", created: 1796200000, choices: [], usage,
    })}\n\n`;
    const heartbeat = ": keep-alive\n\n";
    const onStreamComplete = vi.fn();
    const out = await runThrough([prefix + DONE, DONE + heartbeat + trailer], onStreamComplete);
    expect(out).toBe(prefix + DONE + heartbeat + trailer);
    expect(onStreamComplete).toHaveBeenCalledTimes(1);
    expect(onStreamComplete).toHaveBeenCalledWith(
      { content: "ok", thinking: "" },
      expect.objectContaining({ prompt_tokens: 13, completion_tokens: 7 }),
      expect.any(Number),
    );
  });

  it("drops a duplicate [DONE] left in the EOF buffer", async () => {
    const prefix = FRAMES.slice(0, 2).join("");
    expect(await runThrough([prefix, DONE, "data: [DO", "NE]"])).toBe(prefix + DONE);
  });

  it("emits the sentinel itself when upstream never sent one", async () => {
    const out = await runThrough(FRAMES.slice(0, 3));
    expect(out.match(/data: \[DONE\]/g) || []).toHaveLength(1);
    expect(out.endsWith(DONE)).toBe(true);
  });
});

describe("unavailableResponse retryAfter shape", () => {
  it("puts retryAfter at top level for combo readers", async () => {
    const retryAfter = new Date(Date.now() + 30_000).toISOString();
    const res = unavailableResponse(503, "all locked", retryAfter, "reset after 30s");
    const body = await res.json();
    expect(body.retryAfter).toBe(retryAfter);
    expect(body.retryAfterHuman).toBe("reset after 30s");
    expect(body.error.message).toContain("all locked");
    expect(res.headers.get("retry-after")).toBe("30");
  });
});
