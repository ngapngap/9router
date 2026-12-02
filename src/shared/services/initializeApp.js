import { cleanupProviderConnections } from "@/lib/localDb";
import { getShutdownHooks } from "@/lib/shutdownHooks.js";

// Defer cleanup so the first HTTP request isn't starved by database maintenance.
const STARTUP_DEFER_MS = 3000;

export async function initializeApp() {
  const hooks = getShutdownHooks();
  if (hooks.stopping) return;
  let active;
  const timer = setTimeout(() => {
    if (hooks.stopping) return;
    active = cleanupProviderConnections()
      .catch((e) => console.error("[InitApp] deferred startup failed:", e.message))
      .finally(() => hooks.stop.delete(stop));
  }, STARTUP_DEFER_MS);
  const stop = () => { clearTimeout(timer); return active; };
  hooks.stop.add(stop);
}

export default initializeApp;
