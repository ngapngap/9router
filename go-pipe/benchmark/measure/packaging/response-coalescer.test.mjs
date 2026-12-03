import assert from "node:assert/strict";
import test from "node:test";
import { coalesceBenchmarkSse } from "./response-coalescer.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
function stream() {
  let input;
  let canceled;
  const response = new Response(new ReadableStream({
    start(controller) { input = controller; },
    cancel(reason) { canceled = reason; },
  }), { headers: { "Content-Type": "Text/Event-Stream; charset=utf-8", "Cache-Control": "no-cache" } });
  return {
    response, input,
    enqueue: (text) => input.enqueue(encoder.encode(text)),
    canceled: () => canceled,
  };
}

test("only opted-in, unencoded, lengthless success SSE is wrapped", () => {
  const { response } = stream();
  assert.equal(coalesceBenchmarkSse(response, 0), response);
  for (const value of [-1, 3001, NaN, "3000", 1.5]) {
    assert.throws(() => coalesceBenchmarkSse(response, value), RangeError);
  }
  for (const candidate of [new Response("x"), new Response(null, { status: 204 }),
    new Response("x", { status: 503, headers: { "Content-Type": "text/event-stream" } }),
    ...["Content-Length", "Content-Encoding"].map((header) => new Response("x", {
      headers: { "Content-Type": "text/event-stream", [header]: "1" },
    }))]) assert.equal(coalesceBenchmarkSse(candidate, 1000), candidate);
});

test("first bytes are immediate; later chunks and terminal sentinel keep exact byte order", async () => {
  const s = stream();
  const wrapped = coalesceBenchmarkSse(s.response, 3000);
  assert.deepEqual([...wrapped.headers], [...s.response.headers]);
  const reader = wrapped.body.getReader();
  s.enqueue("");
  s.enqueue("data: head\n\n");
  assert.equal(decoder.decode((await reader.read()).value), "data: head\n\n");
  s.enqueue("data: ă\n");
  s.enqueue("\ndata: [DONE]\n\n");
  s.input.close();
  assert.equal(decoder.decode((await reader.read()).value), "data: ă\n\ndata: [DONE]\n\n");
  assert.equal((await reader.read()).done, true);
  assert.equal(s.response.body.locked, false);
});

test("deadline flushes an idle upstream and preserves the already outstanding read", { timeout: 1500 }, async () => {
  const s = stream();
  const reader = coalesceBenchmarkSse(s.response, 1000).body.getReader();
  s.enqueue("first");
  assert.equal(decoder.decode((await reader.read()).value), "first");
  s.enqueue("idle");
  assert.equal(decoder.decode((await reader.read()).value), "idle");
  s.enqueue("tail");
  s.input.close();
  assert.equal(decoder.decode((await reader.read()).value), "tail");
  assert.equal((await reader.read()).done, true);
});

test("flushes bounded batch before a large chunk and forwards cancellation", async () => {
  const s = stream();
  const reader = coalesceBenchmarkSse(s.response, 3000).body.getReader();
  s.enqueue("x");
  await reader.read();
  s.enqueue("y");
  s.input.enqueue(new Uint8Array(40000).fill(7));
  assert.equal(decoder.decode((await reader.read()).value), "y");
  const large = (await reader.read()).value;
  assert.deepEqual(large, new Uint8Array(40000).fill(7));
  const pending = reader.read();
  await reader.cancel("abort");
  assert.equal((await pending).done, true);
  assert.equal(s.canceled(), "abort");
  assert.equal(s.response.body.locked, false);
});

test("pending upstream rejection propagates after reporting already batched bytes", { timeout: 1500 }, async () => {
  const s = stream();
  const reader = coalesceBenchmarkSse(s.response, 3000).body.getReader();
  s.enqueue("first");
  await reader.read();
  s.enqueue("last");
  assert.equal(decoder.decode((await reader.read()).value), "last");
  const failure = Error("source failed");
  s.input.error(failure);
  await assert.rejects(reader.read(), (error) => error === failure);
  assert.equal(s.response.body.locked, false);
});
