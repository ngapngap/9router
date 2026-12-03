import { PROVIDERS } from "../config/providers.js";
import { REFRESH_LEAD_MS } from "../config/appConstants.js";
import {
  refreshAccessToken,
  refreshCodexToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshAutoClawToken,
  refreshKiroToken,
  refreshKimiToken,
  classifyOAuthRefreshError,
} from "./tokenRefresh/providers.js";

// Re-export the refresh functions supported by the retained provider set.
export {
  refreshAccessToken,
  refreshCodexToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshAutoClawToken,
  refreshKiroToken,
  refreshKimiToken,
  classifyOAuthRefreshError,
};

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export function isUnrecoverableRefreshError(result) {
  return (
    result &&
    typeof result === "object" &&
    (result.error === "unrecoverable_refresh_error" ||
      result.error === "refresh_token_reused" ||
      result.error === "invalid_request" ||
      result.error === "invalid_grant")
  );
}

export function getRefreshLeadMs(provider) {
  return REFRESH_LEAD_MS[provider] || TOKEN_EXPIRY_BUFFER_MS;
}

// Retained OAuth providers with provider-specific refresh protocols.
const REFRESH_HANDLERS = {
  codex: (c, log, proxyOptions) => refreshCodexToken(c.refreshToken, log, proxyOptions),
  autoclaw: (c, log, proxyOptions) => refreshAutoClawToken(c.refreshToken, log, false, c.accessToken, proxyOptions),
  workbuddy: (c, log, proxyOptions) => refreshCodebuddyToken(c.refreshToken, log, "workbuddy", proxyOptions),
  "workbuddy-ai": (c, log, proxyOptions) => refreshCodebuddyIntlToken(c.refreshToken, log, "workbuddy-ai", proxyOptions),
  kiro: (c, log, proxyOptions) => refreshKiroToken(c.refreshToken, c.providerSpecificData, log, proxyOptions),
  kimi: (c, log, proxyOptions) => refreshKimiToken(c.refreshToken, c, log, proxyOptions),
  "kimi-coding": (c, log, proxyOptions) => refreshKimiToken(c.refreshToken, c, log, proxyOptions),
};

export async function getAccessToken(provider, credentials, log, proxyOptions = null) {
  if (!credentials || !credentials.refreshToken || typeof credentials.refreshToken !== "string") {
    log?.warn?.("TOKEN_REFRESH", `No valid refresh token available for provider: ${provider}`);
    return null;
  }
  return _getAccessTokenInternal(provider, credentials, log, proxyOptions);
}

async function _getAccessTokenInternal(provider, credentials, log, proxyOptions) {
  const handler = REFRESH_HANDLERS[provider];
  if (!handler) {
    log?.warn?.("TOKEN_REFRESH", `Unsupported provider for token refresh: ${provider}`);
    return null;
  }
  return handler(credentials, log, proxyOptions);
}

export async function refreshTokenByProvider(provider, credentials, log, proxyOptions = null) {
  if (!credentials?.refreshToken) return null;
  const handler = REFRESH_HANDLERS[provider];
  return handler
    ? handler(credentials, log, proxyOptions)
    : refreshAccessToken(provider, credentials.refreshToken, credentials, log, proxyOptions);
}

export function formatProviderCredentials(provider, credentials, log) {
  const config = PROVIDERS[provider];
  if (!config) {
    log?.warn?.("TOKEN_REFRESH", `No configuration found for provider: ${provider}`);
    return null;
  }

  // Every provider in this build uses the default credential shape.
  return {
    apiKey: credentials.apiKey,
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken
  };
}

export async function getAllAccessTokens(userInfo, log) {
  const results = {};

  if (userInfo.connections && Array.isArray(userInfo.connections)) {
    for (const connection of userInfo.connections) {
      if (connection.isActive && connection.provider) {
        const token = await getAccessToken(connection.provider, {
          refreshToken: connection.refreshToken
        }, log);

        if (token) {
          results[connection.provider] = token;
        }
      }
    }
  }

  return results;
}

export async function refreshWithRetry(refreshFn, maxRetries = 3, log = null) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = attempt * 1000;
      log?.debug?.("TOKEN_REFRESH", `Retry ${attempt}/${maxRetries} after ${delay}ms`);
      await new Promise(r => setTimeout(r, delay));
    }

    try {
      const result = await refreshFn();
      if (result) return result;
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `Attempt ${attempt + 1}/${maxRetries} failed: ${error.message}`);
    }
  }

  log?.error?.("TOKEN_REFRESH", `All ${maxRetries} retry attempts failed`);
  return null;
}
