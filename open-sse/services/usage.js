/**
 * Usage Fetcher - Get usage data from provider APIs
 *
 * Only retained providers with a quota API are wired here. Every handler
 * receives the same `ctx` shape so src/app/api/usage stays provider-agnostic.
 */

import { getAutoClawUsage } from "./usage/autoclaw.js";
import { getCodexUsage } from "./usage/codex.js";
import { getGlmUsage } from "./usage/glm.js";
import { getWorkBuddyUsage, getWorkBuddyAiUsage } from "./usage/workbuddy.js";
import { getKiroUsage } from "./usage/kiro.js";
import { getKimiUsage } from "./usage/kimi.js";
import { getOpenCodeGoUsage } from "./usage/opencode-go.js";
import { getOpenCodeZenUsage } from "./usage/opencode-zen.js";
import { getOllamaUsage } from "./usage/misc.js";

// provider → usage handler (ctx carries every arg each handler needs)
const USAGE_HANDLERS = {
  // OAuth connections store the coding-plan key on accessToken (no apiKey)
  glm: (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions, c.providerSpecificData),
  "glm-cn": (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions, c.providerSpecificData),
  workbuddy: (c) => getWorkBuddyUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "workbuddy-ai": (c) => getWorkBuddyAiUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  codex: (c) => getCodexUsage(c.accessToken, c.proxyOptions, c.providerSpecificData),
  autoclaw: (c) => getAutoClawUsage(c.accessToken, c.proxyOptions),
  kiro: (c) => getKiroUsage(c.accessToken || c.apiKey, c.providerSpecificData, c.proxyOptions),
  kimi: (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData),
  "kimi-coding": (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData),
  "opencode-go": (c) => getOpenCodeGoUsage(c.apiKey, c.proxyOptions),
  "opencode-zen": (c) => getOpenCodeZenUsage(c.apiKey, c.proxyOptions),
  ollama: (c) => getOllamaUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
};

export async function getUsageForProvider(connection, proxyOptions = null, options = {}) {
  const { provider, accessToken, apiKey, providerSpecificData } = connection;

  const handler = USAGE_HANDLERS[provider];
  if (!handler) return { message: `Usage API not implemented for ${provider}` };
  return await handler({
    provider,
    accessToken,
    apiKey,
    providerSpecificData,
    proxyOptions,
    force: options.force === true,
  });
}
