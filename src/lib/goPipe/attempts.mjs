import { createHash, randomUUID } from 'node:crypto';

export const RETRY_WINDOW_MS = 5 * 60_000;
export const PENDING_LEASE_MS = 20 * 60_000;
const MAX_CONTEXTS = 128;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const MAX_RECEIPTS = 512;
const RECEIPT_TTL_MS = 30_000;

const stale = () => ({ status: 409 });
const binding = ({ requestId, attemptId, connectionId }) => JSON.stringify([requestId, attemptId, connectionId]);
const failureFingerprint = ({ seq, status, queued, errorClass, upstreamCode, messageSnippet }) => createHash('sha256')
  .update(JSON.stringify([seq, status, queued, errorClass, upstreamCode ?? null, messageSnippet ?? null])).digest('hex');

// One process, one owner. The active map is the only place retaining prompts or
// refresh state. Receipts are bounded metadata, except a retry frame cached on
// its *active* successor (released with that successor on commit/cancel/expiry).
export function createPipeAttempts({ now = Date.now } = {}) {
  const active = new Map();
  const receipts = new Map();
  let held = 0;

  function receipt(message, outcome, final = null) {
    const at = now();
    for (const [id, prior] of receipts) if (prior.expires <= at) receipts.delete(id);
    if (receipts.size >= MAX_RECEIPTS) receipts.delete(receipts.keys().next().value);
    receipts.set(binding(message), { outcome, final, expires: at + RECEIPT_TTL_MS });
  }

  function remove(context, { endPending = true, abort = true } = {}) {
    if (active.get(context.requestId) !== context) return false;
    active.delete(context.requestId);
    held -= context.bytes;
    clearTimeout(context.timer);
    if (abort) context.controller.abort();
    if (endPending) context.attempt?.end(false);
    context.attempt = null;
    context.previous = null;
    return true;
  }

  function open() {
    return { requestId: randomUUID(), nextSeq: 1, deadline: now() + RETRY_WINDOW_MS, controller: new AbortController(), bytes: 0 };
  }

  function publish(context, attempt, bytes) {
    const live = active.get(context.requestId) === context;
    const budget = live ? Math.max(bytes, context.bytes) : bytes;
    if ((!live && context.attempt) || context.controller.signal.aborted || now() >= context.deadline
      || context.nextSeq > MAX_ATTEMPTS || (!live && active.size >= MAX_CONTEXTS)
      || held - context.bytes + budget > MAX_BYTES) return false;
    if (!live) {
      active.set(context.requestId, context);
      context.timer = setTimeout(() => remove(context), Math.max(1, context.deadline - now()));
      context.timer.unref?.();
    }
    held += budget - context.bytes;
    context.bytes = budget;
    context.attempt?.end(true);
    context.attempt = attempt;
    attempt.start();
    return true;
  }

  async function fail(message, signal) {
    const context = active.get(message.requestId);
    const id = binding(message);
    const fingerprint = failureFingerprint(message);
    if (!context) {
      const cached = receipts.get(id);
      if (cached?.expires > now() && cached.outcome === fingerprint && cached.final) return cached.final;
      return stale();
    }
    if (now() >= context.deadline) { remove(context); return stale(); }
    if (context.previous?.id === id && context.previous.fingerprint === fingerprint && !context.busy) {
      return context.previous.result;
    }
    const attempt = context.attempt;
    if (!attempt || id !== binding(attempt) || message.seq !== context.nextSeq || context.busy) return stale();
    context.busy = true;
    context.nextSeq++;
    context.previous = null;
    try {
      if (signal?.aborted) remove(context);
      if (active.get(context.requestId) !== context) return stale();
      const result = await attempt.decide(message, context, context.nextSeq <= MAX_ATTEMPTS, signal);
      if (signal?.aborted) remove(context);
      if (active.get(context.requestId) !== context) return stale();
      if (context.attempt !== attempt && result.frame) {
        context.previous = { id, fingerprint, result };
      } else {
        attempt.end(message.errorClass !== 'network');
        // A live inline stream is not replayable. Cache only bounded final decisions.
        if (result.final) receipt(message, fingerprint, { status: result.status, message: result.message });
        remove(context, { endPending: false, abort: !result.inline });
      }
      return result;
    } catch {
      remove(context);
      return { status: 503 };
    } finally {
      context.busy = false;
    }
  }

  async function finish(message) {
    const context = active.get(message.requestId);
    const id = binding(message);
    const old = receipts.get(id);
    if (old && old.expires > now()) return old.outcome === message.outcome ? (old.promise || 204) : 409;
    if (!context || now() >= context.deadline || !context.attempt) return 409;
    const committed = message.outcome === 'committed';
    if (id !== binding(context.attempt) && (committed || context.previous?.id !== id)) return 409;
    if (committed && context.busy) return 409;
    const attempt = context.attempt;
    remove(context, { endPending: !committed });
    receipt(message, message.outcome);
    if (!committed) return 204;
    // Share a success/failure receipt while clearing, but never retain the
    // refresh closure beyond delivery of a committed acknowledgement.
    const record = receipts.get(id);
    const clear = attempt.clear;
    record.promise = Promise.resolve().then(clear).then(() => 204, () => 503);
    return record.promise;
  }

  return { open, publish, fail, finish };
}

// App routes may be compiled as separate Next entry bundles in one process.
// Use one process-local owner across those module instances.
const key = Symbol.for('ninerouter.goPipe.attempts.v1');
export const pipeAttempts = globalThis[key] ??= createPipeAttempts();
