// Re-export from open-sse with local logger
import * as log from "../utils/logger.js";
import { getProviderConnectionById, updateProviderConnection } from "../../lib/localDb.js";
import { resolveConnectionProxyConfig } from "../../lib/network/connectionProxy.js";
import {
  TOKEN_EXPIRY_BUFFER_MS as BUFFER_MS,
  getAccessToken as _getAccessToken,
  refreshTokenByProvider as _refreshTokenByProvider,
  formatProviderCredentials as _formatProviderCredentials,
  getAllAccessTokens as _getAllAccessTokens,
  getRefreshLeadMs as _getRefreshLeadMs
} from "open-sse/services/tokenRefresh.js";
import {
  refreshProviderCredentials as _refreshProviderCredentials,
  shouldRefreshCredentials as _shouldRefreshCredentials,
} from "open-sse/services/oauthCredentialManager.js";

export const TOKEN_EXPIRY_BUFFER_MS = BUFFER_MS;

// ─── Re-exports wrapped with local logger ─────────────────────────────────────

export const getAccessToken = async (provider, credentials, proxyOptions = null) =>
  _getAccessToken(provider, credentials, log, await resolveRefreshProxyOptions(credentials, proxyOptions));

export const refreshTokenByProvider = async (provider, credentials, proxyOptions = null) =>
  _refreshTokenByProvider(provider, credentials, log, await resolveRefreshProxyOptions(credentials, proxyOptions));

export const formatProviderCredentials = (provider, credentials) =>
  _formatProviderCredentials(provider, credentials, log);

export const getAllAccessTokens = (userInfo) =>
  _getAllAccessTokens(userInfo, log);

export const shouldRefreshCredentials = (provider, credentials) =>
  _shouldRefreshCredentials(provider, credentials);

// ─── Internal helpers ─────────────────────────────────────────────────────────

async function resolveRefreshProxyOptions(credentials, proxyOptions) {
  const resolved = proxyOptions ?? await resolveConnectionProxyConfig(credentials?.providerSpecificData || {});
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved) || resolved.source === "error") {
    throw new Error("Cannot refresh credentials: connection proxy resolution failed");
  }
  return resolved;
}

function withResolvedProxy(credentials, proxyOptions) {
  return {
    ...credentials,
    providerSpecificData: {
      ...credentials.providerSpecificData,
      connectionProxyEnabled: proxyOptions.connectionProxyEnabled === true,
      connectionProxyUrl: proxyOptions.connectionProxyUrl || "",
      connectionNoProxy: proxyOptions.connectionNoProxy || "",
      connectionProxyPoolId: proxyOptions.proxyPoolId || null,
      vercelRelayUrl: proxyOptions.vercelRelayUrl || "",
      strictProxy: proxyOptions.strictProxy === true,
    },
  };
}

/**
 * Compute an ISO expiry timestamp from a relative expiresIn (seconds).
 * @param {number} expiresIn
 * @returns {string}
 */
function toExpiresAt(expiresIn) {
  return new Date(Date.now() + expiresIn * 1000).toISOString();
}

function normalizeExpiresAt(expiresAt) {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

// ─── Local-specific: persist credentials to localDb ──────────────────────────

/**
 * Persist updated credentials for a connection to localDb.
 * Only fields that are present in `newCredentials` are written.
 *
 * @param {string} connectionId
 * @param {object} newCredentials
 * @returns {Promise<boolean>}
 */
export async function updateProviderCredentials(connectionId, newCredentials) {
  try {
    const updates = {};

    if (newCredentials.accessToken)         updates.accessToken  = newCredentials.accessToken;
    if (newCredentials.refreshToken)        updates.refreshToken = newCredentials.refreshToken;
    if (newCredentials.apiKey)              updates.apiKey       = newCredentials.apiKey;
    if (newCredentials.idToken)             updates.idToken = newCredentials.idToken;
    if (newCredentials.lastRefreshAt)       updates.lastRefreshAt = newCredentials.lastRefreshAt;
    if (newCredentials.expiresAt)           updates.expiresAt = newCredentials.expiresAt;
    if (newCredentials.expiresIn) {
      updates.expiresAt = toExpiresAt(newCredentials.expiresIn);
      updates.expiresIn = newCredentials.expiresIn;
    } else if (newCredentials.expiresAt) {
      const expiresAt = normalizeExpiresAt(newCredentials.expiresAt);
      if (expiresAt) {
        updates.expiresAt = expiresAt;
        updates.expiresIn = Math.max(1, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
      }
    }
    if (newCredentials.providerSpecificData) {
      updates.providerSpecificData = {
        ...(newCredentials.existingProviderSpecificData || {}),
        ...newCredentials.providerSpecificData,
      };
    }

    const result = await updateProviderConnection(connectionId, updates);
    log.info("TOKEN_REFRESH", "Credentials updated in localDb", {
      connectionId,
      success: !!result
    });
    return !!result;
  } catch (error) {
    log.error("TOKEN_REFRESH", "Error updating credentials in localDb", {
      connectionId,
      error: error.message,
    });
    return false;
  }
}

// ─── Local-specific: proactive token refresh ─────────────────────────────────

/**
 * Check whether the provider token is about to expire and refresh it proactively.
 *
 * @param {string} provider
 * @param {object} credentials
 * @param {{ force?: boolean, proxyOptions?: object }} [options]  force=true skips the on-request lead check
 *   (used by background scheduler which applies a larger lead). Explicit proxyOptions bypass resolution.
 * @returns {Promise<object>} updated credentials object
 */
export async function checkAndRefreshToken(provider, credentials, options = {}) {
  let creds = { ...credentials };
  let adoptedProviderSpecificData = false;
  if (!creds.connectionId && creds.id) {
    creds.connectionId = creds.id;
  }

  // Adopt latest DB tokens: providers rotate the refresh token on every refresh, and
  // refreshing with a stale snapshot (reuse) revokes the whole session → account logout.
  if (creds.connectionId) {
    const latest = await getProviderConnectionById(creds.connectionId).catch(() => null);
    const latestRefreshMs = Date.parse(latest?.lastRefreshAt || "");
    const credsRefreshMs = Date.parse(creds.lastRefreshAt || "");
    const dbIsNewer = Number.isFinite(latestRefreshMs)
      && (!Number.isFinite(credsRefreshMs) || latestRefreshMs > credsRefreshMs);
    if (dbIsNewer) {
      creds = {
        ...creds,
        refreshToken: latest.refreshToken || creds.refreshToken,
        accessToken: latest.accessToken || creds.accessToken,
        idToken: latest.idToken || creds.idToken,
        expiresAt: latest.expiresAt || latest.tokenExpiresAt || creds.expiresAt,
        expiresIn: latest.expiresIn ?? creds.expiresIn,
        lastRefreshAt: latest.lastRefreshAt || creds.lastRefreshAt,
        providerSpecificData: latest.providerSpecificData
          ? { ...latest.providerSpecificData }
          : creds.providerSpecificData,
      };
      adoptedProviderSpecificData = !!latest.providerSpecificData;
    }
  }

  const force = options?.force === true;
  const needsRefresh = force || _shouldRefreshCredentials(provider, creds);
  const proxyOptions = needsRefresh || adoptedProviderSpecificData
    ? await resolveRefreshProxyOptions(creds, options?.proxyOptions)
    : null;

  if (needsRefresh) {
    const expiresAt = creds.expiresAt ? new Date(creds.expiresAt).getTime() : null;
    const remaining = expiresAt ? expiresAt - Date.now() : null;
    const refreshLead = _getRefreshLeadMs(provider);

    log.info("TOKEN_REFRESH", "Refreshing provider credentials proactively", {
      provider,
      expiresIn: remaining === null ? null : Math.round(remaining / 1000),
      refreshLeadMs: refreshLead,
      lastRefreshAt: creds.lastRefreshAt || null,
    });

    const newCreds = await _refreshProviderCredentials(provider, creds, log, proxyOptions);
    if (newCreds?.accessToken || newCreds?.apiKey) {
      const mergedCreds = {
        ...newCreds,
        existingProviderSpecificData: creds.providerSpecificData,
      };

      // Persist to DB (non-blocking path continues below)
      await updateProviderCredentials(creds.connectionId, mergedCreds);

      creds = {
        ...creds,
        ...newCreds,
        expiresAt: newCreds.expiresIn
          ? toExpiresAt(newCreds.expiresIn)
          : normalizeExpiresAt(newCreds.expiresAt) || newCreds.expiresAt || creds.expiresAt,
        providerSpecificData: newCreds.providerSpecificData
          ? { ...creds.providerSpecificData, ...newCreds.providerSpecificData }
          : creds.providerSpecificData,
      };
    }
  }

  return proxyOptions ? withResolvedProxy(creds, proxyOptions) : creds;
}
