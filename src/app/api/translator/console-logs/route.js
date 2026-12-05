import { NextResponse } from "next/server";
import { clearConsoleLogs, getConsoleLogs, initConsoleLogCapture } from "@/lib/consoleLogBuffer";
import { getAdapter } from "@/lib/db/driver.js";

initConsoleLogCapture();

// Render persisted pipe-usage rows as console DONE lines so the dashboard
// console shows completions for streams that were piped through the Go
// ingress (their inline DONE log never runs in this process).
async function pipeDoneLines() {
  try {
    const db = await getAdapter();
    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const rows = db.all(
      "SELECT timestamp, model, promptTokens, completionTokens, attemptId FROM usageHistory WHERE attemptId IS NOT NULL AND timestamp >= ? ORDER BY timestamp ASC",
      [since]
    );
    return rows.map((r) => {
      const t = new Date(r.timestamp).toISOString().slice(11, 19);
      return `${t} 🟢 📊 DONE ${r.model} · IN ${r.promptTokens} · OUT ${r.completionTokens}`;
    });
  } catch { return []; }
}

export async function GET() {
  try {
    const logs = getConsoleLogs();
    const done = await pipeDoneLines();
    const merged = done.length ? [...logs, ...done] : logs;
    return NextResponse.json({ success: true, logs: merged });
  } catch (error) {
    console.error("Error getting console logs:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    clearConsoleLogs();
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error clearing console logs:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
