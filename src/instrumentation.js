export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { getShutdownHooks } = await import("@/lib/shutdownHooks.js");
    const hooks = getShutdownHooks();
    if (hooks.stopping) return;
    const { killAllBridges } = await import("@/lib/mcp/stdioSseBridge.js");
    hooks.flush.add(killAllBridges);

    const { startModelCatalogSync, stopModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    if (hooks.stopping) return;
    startModelCatalogSync();
    hooks.stop.add(stopModelCatalogSync);

    const { startBackgroundTokenRefresh, stopBackgroundTokenRefresh } = await import("@/sse/services/backgroundTokenRefresh.js");
    if (hooks.stopping) return;
    startBackgroundTokenRefresh();
    hooks.stop.add(stopBackgroundTokenRefresh);

    // AutoClaw wallet re-check: connections locked by "429 Insufficient points" are
    // probed every 30 minutes and returned to rotation as soon as points are granted.
    // Started here (not from custom-server) because this module is bundled with the app,
    // so the "@/..." imports it reaches resolve.
    const { startPointsRecheck, stopPointsRecheck } = await import("@/sse/services/pointsRecheck.js");
    if (hooks.stopping) return;
    if (startPointsRecheck()) hooks.stop.add(stopPointsRecheck);

    const usage = await import("@/lib/db/repos/usageRepo.js");
    // Older usage writers commit inline; the batching implementation adds a flush hook.
    const flushUsageQueue = Reflect.get(usage, "flushUsageQueue");
    if (typeof flushUsageQueue === "function") hooks.flush.add(flushUsageQueue);
  }
}
