import { afterEach, expect, it, vi } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { translateResponse } from "../../open-sse/translator/index.js";

vi.mock("../../open-sse/translator/index.js", async (importOriginal) => ({
  ...await importOriginal(),
  translateResponse: vi.fn(),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
}));

afterEach(() => vi.restoreAllMocks());

it.each([false, true])("does not parse outgoing JSON again (event wrapper: %s)", async (wrapped) => {
  const terminal = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  translateResponse.mockImplementation((_upstream, _client, input) => input
    ? [wrapped ? { event: "answer", data: terminal } : terminal] : []);
  const terminalJson = JSON.stringify(terminal);
  const parse = vi.spyOn(JSON, "parse");
  const transform = createSSETransformStreamWithLogger(FORMATS.GEMINI, FORMATS.OPENAI, "mock", null, null, "terminal");
  const source = new ReadableStream({
    start(controller) {
      const data = { candidates: [{ content: { parts: [{ text: "answer" }] } }] };
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
      controller.close();
    },
  });
  expect(await new Response(source.pipeThrough(transform)).text())
    .toBe(`${wrapped ? "event: answer\n" : ""}data: ${terminalJson}\n\ndata: [DONE]\n\n`);
  expect(parse.mock.calls.some(([input]) => input === terminalJson)).toBe(false);
});
