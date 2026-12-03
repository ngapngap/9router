import { getSettings } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";

let initialized = false;
let initializing;

export async function ensureOutboundProxyInitialized() {
  if (initialized) return true;
  if (initializing) return initializing;

  initializing = Promise.resolve().then(async () => {
    try {
      const settings = await getSettings();
      applyOutboundProxyEnv(settings);
      initialized = true;
    } catch (error) {
      console.error("[ServerInit] Error initializing outbound proxy:", error);
    } finally {
      initializing = undefined;
    }

    return initialized;
  });
  return initializing;
}

// Defer init so HTTP server accepts connections first
setImmediate(() => {
  ensureOutboundProxyInitialized().catch(console.log);
});

export default ensureOutboundProxyInitialized;
