import { applyOutboundProxyEnv } from '@/lib/network/outboundProxy.js';
import { resolveConnectionProxyConfig } from '@/lib/network/connectionProxy.js';
import { inspectProxyRoute } from 'open-sse/utils/proxyFetch.js';

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);
const URLS = [
  'https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw/v1/chat/completions',
  'https://autoglm-api.zhipuai.cn/autoclaw-proxy/proxy/autoclaw/v1/chat/completions',
];

function validUrl(value, protocols) {
  if (typeof value !== 'string' || /[\r\n`$]/.test(value)) return false;
  try {
    const url = new URL(value);
    return protocols.has(url.protocol) && Boolean(url.hostname);
  } catch { return false; }
}

const failure = () => new Error('Outbound proxy policy unavailable');

export function installLiveOutboundSettings(settings) {
  if (!settings || (settings.outboundProxyEnabled && !validUrl(typeof settings.outboundProxyUrl === "string" ? settings.outboundProxyUrl.trim() : null, PROXY_PROTOCOLS))) {
    console.error('[EGRESS-DBG] resolveCanaryCredentials throw:', JSON.stringify({ route: { source: route?.source, proxyPoolId: route?.proxyPoolId, proxyPool: !!route?.proxyPool, connectionProxyEnabled: route?.connectionProxyEnabled, connectionProxyUrl: route?.connectionProxyUrl, vercelRelayUrl: route?.vercelRelayUrl }, input: { proxyPoolId: input.proxyPoolId, connectionProxyPoolId: input.connectionProxyPoolId, connectionProxyEnabled: input.connectionProxyEnabled } }));
    throw failure();
  }
  applyOutboundProxyEnv(settings);
}

export async function resolveCanaryCredentials(credentials, settings, targetUrl = null) {
  // Use raw connection data, never the previous attempt's normalized overlay.
  // Virtual no-auth providers only have normalized fields on their credentials.
  const raw = credentials._connection?.providerSpecificData || credentials.providerSpecificData || {};
  const input = !credentials._connection && raw.connectionProxyPoolId
    ? { ...raw, proxyPoolId: raw.connectionProxyPoolId } : raw;
  const route = await resolveConnectionProxyConfig(input);
  if (!route || route.source === 'error'
    || (route.proxyPoolId && !route.proxyPool && route.source !== 'legacy')
    || (route.connectionProxyEnabled && !route.connectionProxyUrl)
    || (route.vercelRelayUrl && !validUrl(route.vercelRelayUrl, new Set(['https:', 'http:'])))) {
    console.error('[EGRESS-DBG] resolveCanaryCredentials throw:', JSON.stringify({ route: { source: route?.source, proxyPoolId: route?.proxyPoolId, proxyPool: !!route?.proxyPool, connectionProxyEnabled: route?.connectionProxyEnabled, connectionProxyUrl: route?.connectionProxyUrl, vercelRelayUrl: route?.vercelRelayUrl }, input: { proxyPoolId: input.proxyPoolId, connectionProxyPoolId: input.connectionProxyPoolId, connectionProxyEnabled: input.connectionProxyEnabled } }));
    throw failure();
  }
  // No await between installing this attempt's settings and leasing the route.
  installLiveOutboundSettings(settings);
  const canaryProxyOptions = targetUrl && URLS.includes(targetUrl)
    ? { ...route, verifiedOrigins: new Map([[new URL(targetUrl).origin, verifyRoute(targetUrl, route)]]) }
    : route;
  if (targetUrl && !URLS.includes(targetUrl)) verifyRoute(targetUrl, route);
  return {
    ...credentials,
    providerSpecificData: {
      ...credentials.providerSpecificData,
      connectionProxyEnabled: route.connectionProxyEnabled === true,
      connectionProxyUrl: route.connectionProxyUrl || '',
      connectionNoProxy: route.connectionNoProxy || '',
      connectionProxyPoolId: route.proxyPoolId || null,
      vercelRelayUrl: route.vercelRelayUrl || '',
      strictProxy: route.strictProxy === true,
    },
    canaryProxyOptions,
  };
}

export function verifyRoute(url, route) {
  const selection = inspectProxyRoute(url, route);
  if (selection.unresolved || (selection.proxyUrl && !validUrl(selection.proxyUrl, PROXY_PROTOCOLS))) throw failure();
  return selection;
}

// Refresh can run on either registered host using Node's existing OAuth routine.
export function verifyAutoClawRefreshRoutes(route) {
  const { verifiedOrigins: _attemptSnapshot, ...rawRoute } = route;
  const verifiedOrigins = new Map(URLS.map(url => [new URL(url).origin, verifyRoute(url, rawRoute)]));
  return { ...route, verifiedOrigins };
}

export function allowDirectAutoClaw(url, route) {
  return URLS.includes(url) && verifyRoute(url, route).kind === 'direct';
}
