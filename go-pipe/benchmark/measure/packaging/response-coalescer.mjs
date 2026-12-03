// Benchmark overlay only: batch already-serialized SSE bytes before Next's
// network writer. Do not change parser, provider, policy or accounting paths.
import { performance } from "node:perf_hooks";

const MAX_WINDOW_US = 3000;
const BATCH_BYTES = 32 * 1024;
const BUDGET_BYTES = 4 * 1024 * 1024;
const DEADLINE = Symbol("deadline");
let retainedBytes = 0;

export function coalesceBenchmarkSse(response, windowUs) {
  if (!Number.isSafeInteger(windowUs) || windowUs < 0 || windowUs > MAX_WINDOW_US) {
    throw new RangeError("benchmark SSE coalescing window must be 0–3000 µs");
  }
  if (
    windowUs === 0 || !response.body || response.status !== 200 ||
    response.headers.has("content-encoding") || response.headers.has("content-length") ||
    response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "text/event-stream"
  ) return response;

  const reader = response.body.getReader();
  const windowMs = windowUs / 1000;
  let pending;
  let spill;
  let upstreamFailure;
  let batch;
  let used = 0;
  let expires;
  let timer;
  let unpark;
  let first = true;
  let stopped = false;

  function release() {
    if (batch) retainedBytes -= BATCH_BYTES;
    batch = undefined;
    used = 0;
  }

  function stopTimer() {
    clearTimeout(timer);
    if (unpark) unpark(DEADLINE);
    unpark = undefined;
  }

  function flush(controller) {
    if (!batch) return;
    const output = batch.subarray(0, used);
    release();
    controller.enqueue(output);
  }

  async function read() {
    if (upstreamFailure) return upstreamFailure;
    if (spill) {
      const value = spill;
      spill = undefined;
      return { value, done: false };
    }
    // A timer can win with a read outstanding. Keep that exact read for
    // the next pull: issuing a replacement read would consume bytes twice.
    // Keep rejections handled even if the timer wins and the consumer pauses.
    pending ??= reader.read().catch((error) => ({ failure: error }));
    let result;
    if (batch) {
      const remaining = expires - performance.now();
      if (remaining <= 0) return DEADLINE;
      try {
        result = await Promise.race([pending, new Promise((resolve) => {
          unpark = resolve;
          timer = setTimeout(resolve, Math.ceil(remaining), DEADLINE);
        })]);
      } finally {
        stopTimer();
      }
    } else {
      result = await pending;
    }
    if (result !== DEADLINE) pending = undefined;
    return result;
  }

  const body = new ReadableStream({
    async pull(controller) {
      try {
        while (!stopped) {
          const result = await read();
          if (stopped) return;
          if (result === DEADLINE) {
            flush(controller);
            return;
          }
          if (Object.hasOwn(result, "failure")) {
            if (batch) {
              upstreamFailure = result;
              flush(controller);
              return;
            }
            throw result.failure;
          }
          if (result.done) {
            flush(controller);
            stopped = true;
            reader.releaseLock();
            controller.close();
            return;
          }
          const value = result.value;
          if (!(value instanceof Uint8Array)) throw new TypeError("non-byte SSE chunk");
          if (!value.byteLength) continue;
          if (batch && (performance.now() >= expires || used + value.byteLength > BATCH_BYTES)) {
            spill = value;
            flush(controller);
            return;
          }
          if (first || value.byteLength >= BATCH_BYTES || (!batch && retainedBytes >= BUDGET_BYTES)) {
            first = false;
            controller.enqueue(value);
            return;
          }
          if (!batch) {
            batch = new Uint8Array(BATCH_BYTES);
            retainedBytes += BATCH_BYTES;
            expires = performance.now() + windowMs;
          }
          batch.set(value, used);
          used += value.byteLength;
          if (used === BATCH_BYTES) {
            flush(controller);
            return;
          }
        }
      } catch (error) {
        if (stopped) return;
        stopped = true;
        stopTimer();
        release();
        controller.error(error);
        // Cleanup must not delay delivery of the original upstream error.
        const cleanup = reader.cancel(error);
        reader.releaseLock();
        void cleanup.catch(() => {});
      }
    },
    cancel(reason) {
      stopped = true;
      stopTimer();
      release();
      spill = undefined;
      const cleanup = reader.cancel(reason);
      reader.releaseLock();
      return cleanup;
    },
  }, { highWaterMark: 0 });
  return new Response(body, response);
}
