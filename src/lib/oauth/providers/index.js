// Install the proxy-aware global fetch wrapper used by app-side OAuth requests.
import "open-sse/utils/proxyFetch.js";
import { generatePKCE } from "../utils/pkce.js";
import codex from "./codex.js";
import autoclaw from "./autoclaw.js";
import workbuddy from "./workbuddy.js";
import workbuddyAi from "./workbuddy-ai.js";
import glm from "./glm.js";
import kiro from "./kiro.js";
import kimi from "./kimi.js";
import kilocode from "./kilocode.js";
export { fetchKiroProfileArn } from "../providerHelpers.js";
export { validatePastedToken as validatePastedAutoClawToken } from "./autoclaw.js";

export const PROVIDERS = Object.freeze({ autoclaw, codex, workbuddy, "workbuddy-ai": workbuddyAi, glm, kiro, kimi, "kimi-coding": kimi, kilocode });
export function getProvider(name) {
  if (typeof name !== "string" || !Object.hasOwn(PROVIDERS, name)) throw new Error("Unknown OAuth provider");
  return PROVIDERS[name];
}
export function getProviderNames() { return Object.keys(PROVIDERS); }

// Never merge request-supplied configuration into registry-controlled endpoints.
export async function generateAuthData(providerName, redirectUri) {
  const provider = getProvider(providerName);
  const pkce = generatePKCE();
  const authUrl = provider.buildAuthUrl?.(provider.config, redirectUri, pkce.state, pkce.codeChallenge) ?? null;
  return { ...pkce, authUrl, redirectUri, flowType: provider.flowType };
}
export async function exchangeTokens(providerName, code, redirectUri, codeVerifier) {
  const provider = getProvider(providerName);
  if (!provider.exchangeToken) throw new Error("Authorization-code exchange is not supported");
  return provider.exchangeToken(provider.config, code, redirectUri, codeVerifier);
}
export async function requestDeviceCode(providerName, codeChallenge, options = {}) {
  const provider = getProvider(providerName);
  if (provider.flowType !== "device_code") throw new Error("Device authorization is not supported");
  return provider.requestDeviceCode(provider.config, codeChallenge, options);
}
export async function pollForToken(providerName, deviceCode, codeVerifier, extraData = {}) {
  const provider = getProvider(providerName);
  if (provider.flowType !== "device_code") throw new Error("Device authorization is not supported");
  const result = await provider.pollToken(provider.config, deviceCode, codeVerifier, extraData);
  if (result.ok && result.data?.access_token) {
    try {
      const extra = provider.postExchange ? await provider.postExchange(result.data) : null;
      return { success: true, tokens: provider.mapTokens(result.data, extra) };
    } catch {
      return { success: false, error: "exchange_failed", errorDescription: "Unable to complete provider sign-in", fatal: true };
    }
  }
  const allowedErrors = new Set(["authorization_pending", "slow_down", "access_denied", "expired_token", "invalid_grant"]);
  const error = allowedErrors.has(result.data?.error) ? result.data.error : "authorization_failed";
  return { success: false, error, pending: error === "authorization_pending" || error === "slow_down" };
}
