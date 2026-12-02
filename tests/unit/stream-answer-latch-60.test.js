import { expect, it, vi } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}),
}));

const encoder = new TextEncoder();
const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({
  id: "chatcmpl-latch", object: "chat.completion.chunk", created: 1,
  choices: [{ index: 0, delta, finish_reason }],
})}\n\n`;
const tool = { index: 0, id: "call_latch", type: "function", function: { name: "lookup", arguments: "{}" } };

async function runPassthrough(frames) {
  const order = [];
  const complete = vi.fn(() => order.push("complete"));
  const onTruncated = vi.fn(() => order.push("truncated"));
  const transform = createPassthroughStreamWithLogger("autoclaw", null, "latch", null, {}, complete, null, null, onTruncated);
  const source = new ReadableStream({
    start(controller) {
      for (const sse of frames) controller.enqueue(encoder.encode(sse));
      controller.close();
    },
  });
  return { text: await new Response(source.pipeThrough(transform)).text(), complete, onTruncated, order };
}

it("forwards all bytes, estimates against full text, and reports truncation despite bounded previews", async () => {
  const text = "A".repeat(8192);
  const reasoning = "R".repeat(6144);
  const result = await runPassthrough([frame({ reasoning_content: reasoning }), frame({ content: text }), frame({ content: "tail" })]);
  expect(result.text).toContain(text);
  expect(result.text).toContain(reasoning);
  expect(result.text).toContain('"content":"tail"');
  expect(result.text).toContain('"error":');
  expect(result.order).toEqual(["truncated", "complete"]);
  expect(result.onTruncated.mock.calls[0][0]).toEqual({ truncated: true, content: text.slice(0, 4096) });
  const [preview, usage] = result.complete.mock.calls[0];
  expect(preview).toEqual({ content: text.slice(0, 4096), thinking: reasoning.slice(0, 4096) });
  expect(usage.completion_tokens).toBe((8192 + 6144 + 4) / 4);
});

it.each([["reasoning", { reasoning_content: "thinking" }], ["tool", { tool_calls: [tool] }]])(
  "does not treat a %s-only turn as a truncated answer", async (_label, delta) => {
    const { text, onTruncated } = await runPassthrough([frame(delta)]);
    expect(text).not.toContain('"error":');
    expect(text).toContain(JSON.stringify(delta));
    expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
    expect(onTruncated.mock.calls[0][0]).toEqual({ truncated: false, content: "" });
  },
);

it("flushes the Responses head and delivers a tool-only turn in order", async () => {
  const transform = createSSETransformStreamWithLogger(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, "autoclaw");
  const input = "\n\n" + frame({ role: "assistant" }) + frame({ tool_calls: [tool] }) + frame({}, "tool_calls") + "data: [DONE]\n\n";
  const source = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(input)); controller.close(); },
  });
  const text = await new Response(source.pipeThrough(transform)).text();
  expect(text.startsWith("\n\n")).toBe(true);
  const events = [...text.matchAll(/^event: (.*)$/gm)].map((match) => match[1]);
  expect(events[0]).toBe("response.created");
  expect(events).toContain("response.function_call_arguments.done");
  expect(events.at(-1)).toBe("response.completed");
  expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
});
