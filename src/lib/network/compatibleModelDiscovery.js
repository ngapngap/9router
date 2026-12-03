// Public ingress and the retained Node route may load separate Next bundles.
// Use one lease set per Node process, not one per route module instance.
const probesKey = Symbol.for("9router.compatible-model-discovery.probes");
const activeProbes = globalThis[probesKey] ??= new Set();
export function usesPrivateCompatibleDiscovery() {
  return globalThis[Symbol.for("9router.compatibleModelDiscovery.privateIngress")] === true;
}

const MAX_ACTIVE_PROBES = 32;
const PROBE_TIMEOUT_MS = 5000;
const MODEL_PATHS = ["/v1/models", "/api/v1/models", "/v1/v1/models"];
const matchesModelsPath = (target, prefix = "") => MODEL_PATHS.some((route) => {
  const entry = `${prefix}${route}`;
  return target === entry || target.startsWith(`${entry}/`);
});

const hostname = (url) => url.hostname.replace(/\.$/, "");
const port = (url) => url.port || (url.protocol === "https:" ? "443" : "80");
const path = (url) => url.pathname.replace(/\/+$/, "");

function httpUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function isKnownSelf(url) {
  const targetPath = path(url);
  const targetHost = hostname(url);
  // BASE_URL can include a reverse-proxy mount path. Do not infer the
  // deployment origin from Host, X-Forwarded-* or any other request data.
  for (const value of [process.env.BASE_URL, process.env.__NEXT_PRIVATE_ORIGIN]) {
    const base = httpUrl(value);
    if (!base || base.protocol !== url.protocol || port(base) !== port(url) || hostname(base) !== targetHost) continue;
    const basePath = path(base);
    if (matchesModelsPath(targetPath) || matchesModelsPath(targetPath, basePath) ||
        (basePath && targetPath === `${basePath}/models`)) return true;
  }

  if (port(url) !== String(Number(process.env.PORT || 20128)) || !matchesModelsPath(targetPath)) return false;
  const listenerHost = process.env.HOSTNAME?.toLowerCase().replace(/\.$/, "");
  return targetHost === listenerHost || targetHost === "localhost" || targetHost === "0.0.0.0" ||
    targetHost === "[::]" || targetHost === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(targetHost) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/.test(targetHost);
}

// Never join an in-flight request: it might be waiting for this very catalog
// response. Unknown aliases and multi-instance cycles are cut when a running
// process encounters a target it is still probing. The caller retains its
// configured, static, custom and alias model entries when there is no result.
export async function discoverCompatibleModels(target, fetchModels) {
  const url = httpUrl(target);
  if (!url || isKnownSelf(url)) return [];
  const key = `${url.protocol}//${hostname(url)}:${port(url)}${path(url)}`;
  if (activeProbes.has(key) || activeProbes.size >= MAX_ACTIVE_PROBES) return [];
  activeProbes.add(key);

  const controller = new AbortController();
  let timeoutId;
  try {
    const deadline = new Promise((resolve) => {
      timeoutId = setTimeout(() => {
        resolve([]);
        controller.abort();
      }, PROBE_TIMEOUT_MS);
    });
    // Keep the lease until the underlying operation settles even if the
    // caller has already fallen back after the deadline.
    const pending = Promise.resolve()
      .then(() => fetchModels(controller.signal))
      .catch(() => [])
      .finally(() => activeProbes.delete(key));
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timeoutId);
  }
}
