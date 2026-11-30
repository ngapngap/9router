import { cleanupProviderConnections } from "@/lib/localDb";
import { killAllBridges } from "@/lib/mcp/stdioSseBridge";

process.setMaxListeners(20);

// Survive Next.js hot reload
const g = global.__appSingleton ??= {};

// Defer heavy startup work so the first HTTP request (login → dashboard) isn't
// starved by DB cleanup and OAuth pings.
const STARTUP_DEFER_MS = 3000;

export async function initializeApp() {
  try {
    if (!g.signalHandlersRegistered) {
      const cleanup = () => {
        try { killAllBridges(); } catch { /* best effort */ }
        process.exit();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      g.signalHandlersRegistered = true;
    }

    // Defer the heavy work — nothing here blocks incoming requests.
    setTimeout(() => {
      runHeavyStartup().catch((e) => console.error("[InitApp] deferred startup failed:", e.message));
    }, STARTUP_DEFER_MS);
  } catch (error) {
    console.error("[InitApp] Error:", error);
  }
}

async function runHeavyStartup() {
  await cleanupProviderConnections();
  // Proactive OAuth token refresh. Module is idempotent
  // and also started from custom-server.js when that entry is used.
  import("@/sse/services/backgroundTokenRefresh.js")
    .then(({ startBackgroundTokenRefresh }) => startBackgroundTokenRefresh())
    .catch((e) => console.log("[BackgroundTokenRefresh] scheduler start failed:", e.message));

  // AutoClaw wallet re-check: connections locked by "429 Insufficient points" are probed
  // every 30 minutes and returned to rotation as soon as points are granted again.
  import("@/sse/services/pointsRecheck.js")
    .then(({ startPointsRecheck }) => startPointsRecheck())
    .catch((e) => console.log("[PointsRecheck] scheduler start failed:", e.message));
}

export default initializeApp;
