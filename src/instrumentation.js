export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    // AutoClaw wallet re-check: connections locked by "429 Insufficient points" are
    // probed every 30 minutes and returned to rotation as soon as points are granted.
    // Started here (not from custom-server) because this module is bundled with the app,
    // so the "@/..." imports it reaches resolve.
    const { startPointsRecheck } = await import("@/sse/services/pointsRecheck.js");
    startPointsRecheck();
  }
}
