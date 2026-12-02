import { NextResponse } from "next/server";
import { getShutdownHooks } from "@/lib/shutdownHooks.js";
import { killAppProcesses } from "@/lib/appUpdater";

// Shutdown app to release file locks for manual update
export async function POST() {
  try {
    await killAppProcesses();
  } catch { /* best effort */ }

  const response = NextResponse.json({ success: true, message: "Shutting down for manual update..." });

  setTimeout(() => {
    const { shutdown } = getShutdownHooks();
    if (shutdown) void shutdown();
    else process.exit(0);
  }, 500);

  return response;
}
