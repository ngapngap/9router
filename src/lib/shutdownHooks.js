// Shared with the standalone wrapper even when Next compiles separate route bundles.
export function getShutdownHooks() {
  return globalThis[Symbol.for("9router.shutdownHooks")] ??= {
    stopping: false, stop: new Set(), flush: new Set(), close: new Set(),
  };
}
