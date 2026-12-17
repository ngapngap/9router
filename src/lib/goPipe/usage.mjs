import { persistPipeUsageBatch } from "../db/repos/usageRepo.js";
import { initConsoleLogCapture } from "@/lib/consoleLogBuffer";

// Ensure the console hook is installed in whatever worker executes this
// route: usage batches arrive on a dedicated IPC request and would
// otherwise bypass the dashboard console capture initialized in layout.
initConsoleLogCapture();
import { encodeUsageAcks, readUsageBatch } from "./ipcV1.mjs";

const MAX_ACCEPTED_AGE_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const failure = (error, status) => Response.json({ error }, {
  status,
  headers: { "cache-control": "no-store" },
});

// Caller must authenticate the dedicated UDS callback before entering here.
export async function handlePipeUsage(request) {
  const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/x-ndjson" || request.headers.has("content-encoding")) {
    return failure("invalid_usage_batch", 400);
  }

  let events;
  try {
    events = await readUsageBatch(request);
    const now = Date.now();
    if (!events.length || events.some(({ eventId, requestId, attemptId, usageMeta: m }) =>
      requestId.includes("/") || attemptId.includes("/") || eventId !== `${requestId}/${attemptId}/final` ||
      m.startedAtMs < now - MAX_ACCEPTED_AGE_MS || m.startedAtMs > now + MAX_CLOCK_SKEW_MS)) {
      return failure("invalid_usage_batch", 400);
    }
  } catch {
    return failure("invalid_usage_batch", 400);
  }

  try {
    const eventIds = await persistPipeUsageBatch(events);
    // Console Log parity with the Node inline path: emit the DONE line for
    // each piped stream so the dashboard console shows completions too.
    for (const event of events) {
      try {
        const tokens = event.usage?.tokens || {};
        const m = event.usageMeta || {};
        const totalMs = Math.max(1, Date.now() - (m.startedAtMs || Date.now()));
        console.log(`📊 DONE ${totalMs}ms · IN ${tokens.input ?? 0} · OUT ${tokens.output ?? 0}`);
      } catch { /* logging must never break usage persistence */ }
    }
    const encoded = encodeUsageAcks(eventIds.map((eventId) => ({ v: 1, kind: "usageAck", eventId })));
    return new Response(encoded, {
      headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" },
    });
  } catch (err) {
    console.error("[usage] persistPipeUsageBatch failed:", err?.message || err, err?.stack?.slice(0, 600) || "");
    return failure("usage_commit_failed", 503);
  }
}
