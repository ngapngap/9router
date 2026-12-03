import { createHash, randomUUID } from "node:crypto";
import { PROVIDERS, PROVIDER_OAUTH } from "../../config/providers.js";
import { buildKimiHeaders } from "../../config/appConstants.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { dedupRefresh } from "./dedup.js";
import { buildExternalIdpRefreshParams } from "../../../src/lib/oauth/kiroExternalIdp.js";
import { assertValidAwsRegion } from "../../../src/lib/oauth/constants/oauth.js";

// Public desktop-client fingerprint, not a user credential.
const AUTH_APP_ID = "100003";
const AUTH_APP_KEY = "38d2391985e2369a5fb8227d8e6cd5e5";

// Per-provider refresh variants for the generic path. Keys not listed fall back
// to the default form-encoded OAuth2 refresh with client_id + client_secret.
// Kimi uses a public device-flow client plus stable per-connection X-Msh headers.
// AutoClaw and WorkBuddy have dedicated refresh functions below.
const REFRESH_PROFILES = {
  kimi: {
    dedupKey: "kimi",
    includeClientSecret: false,
    extraHeaders: (creds) => buildKimiHeaders(creds?.providerSpecificData?.deviceId),
  },
};

function resolveRefreshUrl(provider, config, profile) {
  if (profile?.url) {
    try { return profile.url(); } catch { /* fall through */ }
  }
  return config?.refreshUrl || PROVIDER_OAUTH[provider]?.tokenUrl || null;
}

function buildRefreshBody(profile, config, refreshToken) {
  const fmt = profile?.bodyFormat === "json" ? "json" : "form";
  const includeSecret = profile?.includeClientSecret === undefined
    ? true
    : typeof profile.includeClientSecret === "function"
      ? profile.includeClientSecret(config)
      : profile.includeClientSecret;
  const payload = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.clientId,
  };
  if (includeSecret && config.clientSecret) payload.client_secret = config.clientSecret;
  if (fmt === "json") return { format: "json", body: JSON.stringify(payload) };
  return { format: "form", body: new URLSearchParams(payload) };
}

// Explicit account proxy options must reach the transport; otherwise preserve
// the existing globally wrapped fetch used by callers without account options.
function fetchRefresh(url, options, proxyOptions) {
  return proxyOptions ? proxyAwareFetch(url, options, proxyOptions) : fetch(url, options);
}

export async function refreshAccessToken(provider, refreshToken, credentials, log, proxyOptions = null) {
  const config = PROVIDERS[provider];
  const profile = REFRESH_PROFILES[provider] || {};
  const url = resolveRefreshUrl(provider, config, profile);

  if (!config || !url) {
    log?.warn?.("TOKEN_REFRESH", `No refresh URL configured for provider: ${provider}`);
    return null;
  }

  if (!refreshToken) {
    log?.warn?.("TOKEN_REFRESH", `No refresh token available for provider: ${provider}`);
    return null;
  }

  const dedupKey = profile.dedupKey || provider;

  return dedupRefresh(dedupKey, refreshToken, async () => {
  try {
    const { format: bodyFormat, body } = buildRefreshBody(profile, config, refreshToken);
    const headers = {
      "Content-Type": bodyFormat === "json" ? "application/json" : "application/x-www-form-urlencoded",
      Accept: "application/json",
      ...(profile.extraHeaders ? (profile.extraHeaders(credentials, config) || {}) : {}),
    };
    const response = await fetchRefresh(url, { method: "POST", headers, body }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", `Failed to refresh token for ${provider}`, {
        status: response.status,
        error: errorText,
      });
      return null;
    }

    const tokens = await response.json();

    log?.info?.("TOKEN_REFRESH", `Successfully refreshed token for ${provider}`, {
      hasNewAccessToken: !!tokens.access_token,
      hasNewRefreshToken: !!tokens.refresh_token,
      expiresIn: tokens.expires_in,
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresIn: tokens.expires_in,
      ...(profile.parse ? (profile.parse(tokens) || {}) : {}),
    };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Error refreshing token for ${provider}`, {
      error: error.message,
    });
    return null;
  }
  }, log);
}

// Public OAuth client: rotate through the configured token endpoint without logging token data.
export async function refreshCodexToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("codex", refreshToken, async () => {
    try {
      const config = PROVIDER_OAUTH.codex;
      const response = await proxyAwareFetch(config.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          client_id: config.clientId,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          scope: config.refresh.scope,
        }),
      }, proxyOptions);
      if (!response.ok) {
        const { permanent } = classifyOAuthRefreshError(await response.text(), response.status);
        log?.warn?.("TOKEN_REFRESH", `Codex refresh failed (${response.status})`);
        return permanent ? { error: "unrecoverable_refresh_error" } : null;
      }
      const tokens = await response.json();
      if (typeof tokens.access_token !== "string" || !tokens.access_token) return null;
      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        idToken: tokens.id_token,
        expiresIn: tokens.expires_in,
      };
    } catch {
      log?.warn?.("TOKEN_REFRESH", "Codex refresh transport failed");
      return null;
    }
  }, log);
}

// CLIProxyAPI DeviceFlowClient.RefreshToken: form body (no client_secret) + X-Msh-* headers
// Delegate to refreshAccessToken("kimi", ...) — profile carries the X-Msh headers.
export async function refreshKimiToken(refreshToken, credentials, log, proxyOptions = null) {
  return refreshAccessToken("kimi", refreshToken, credentials, log, proxyOptions);
}

export function classifyOAuthRefreshError(errorText = "", status = 0) {
  let parsed = null;
  try {
    parsed = errorText ? JSON.parse(errorText) : null;
  } catch {
    parsed = null;
  }

  const code = parsed?.error?.code || parsed?.error || parsed?.error_code || "";
  const description = parsed?.error_description || parsed?.message || errorText || "";
  const combined = `${code} ${description}`.toLowerCase();
  const permanent = [
    "refresh_token_expired",
    "refresh_token_reused",
    "refresh_token_invalidated",
    "invalid_grant",
  ].some((marker) => combined.includes(marker));

  return { status, code, description, permanent };
}

async function resolveKiroProfileArnPatch(providerSpecificData, accessToken, refreshedArn, proxyOptions) {
  if (providerSpecificData?.profileArn) return {};
  let profileArn = refreshedArn?.trim?.() || null;
  if (!profileArn) {
    const { fetchKiroProfileArn } = await import("../../../src/lib/oauth/providers.js");
    profileArn = await fetchKiroProfileArn(accessToken, undefined, proxyOptions);
  }
  return profileArn ? { providerSpecificData: { profileArn } } : {};
}

export async function refreshKiroToken(refreshToken, providerSpecificData, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("kiro", refreshToken, async () => {
    const authMethod = providerSpecificData?.authMethod;
    const clientId = providerSpecificData?.clientId;
    const clientSecret = providerSpecificData?.clientSecret;
    const region = providerSpecificData?.region;

    if (authMethod === "external_idp") {
      let refreshRequest;
      try {
        refreshRequest = buildExternalIdpRefreshParams(refreshToken, providerSpecificData);
      } catch (error) {
        log?.warn?.("TOKEN_REFRESH", `Invalid Kiro external_idp refresh config: ${error.message}`);
        return null;
      }

      const response = await proxyAwareFetch(refreshRequest.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: refreshRequest.body,
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro external_idp token", {
          status: response.status,
          error: errorText,
        });
        return null;
      }

      const tokens = await response.json();
      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro external_idp token", {
        hasNewAccessToken: !!tokens.access_token,
        hasNewRefreshToken: !!tokens.refresh_token,
        expiresIn: tokens.expires_in,
      });
      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        expiresIn: tokens.expires_in,
        providerSpecificData: refreshRequest.providerSpecificData,
      };
    }

    if (clientId && clientSecret) {
      let endpoint = PROVIDER_OAUTH.kiro?.tokenUrl;
      if (authMethod === "idc" && region) {
        try {
          // Stored account metadata is untrusted; validate before embedding it
          // in a hostname so refresh credentials cannot be sent to another host.
          assertValidAwsRegion(region);
        } catch (error) {
          log?.warn?.("TOKEN_REFRESH", `Invalid Kiro refresh region: ${error.message}`);
          return null;
        }
        endpoint = `https://oidc.${region}.amazonaws.com/token`;
      }
      if (!endpoint) {
        log?.warn?.("TOKEN_REFRESH", "No Kiro AWS refresh URL configured");
        return null;
      }

      const response = await proxyAwareFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          clientId,
          clientSecret,
          refreshToken,
          grantType: "refresh_token",
        }),
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro AWS token", {
          status: response.status,
          error: errorText,
        });
        return null;
      }

      const tokens = await response.json();
      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro AWS token", {
        hasNewAccessToken: !!tokens.accessToken,
        expiresIn: tokens.expiresIn,
      });
      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || refreshToken,
        expiresIn: tokens.expiresIn,
        ...(await resolveKiroProfileArnPatch(providerSpecificData, tokens.accessToken, tokens.profileArn, proxyOptions)),
      };
    }

    const endpoint = PROVIDERS.kiro?.tokenUrl;
    if (!endpoint) {
      log?.warn?.("TOKEN_REFRESH", "No Kiro social refresh URL configured");
      return null;
    }
    const response = await proxyAwareFetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "kiro-cli/1.0.0",
      },
      body: JSON.stringify({ refreshToken }),
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro social token", {
        status: response.status,
        error: errorText,
      });
      return null;
    }

    const tokens = await response.json();
    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro social token", {
      hasNewAccessToken: !!tokens.accessToken,
      expiresIn: tokens.expiresIn,
    });
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || refreshToken,
      expiresIn: tokens.expiresIn,
      ...(await resolveKiroProfileArnPatch(providerSpecificData, tokens.accessToken, tokens.profileArn, proxyOptions)),
    };
  }, log);
}

export async function refreshAutoClawToken(refreshToken, log, isCn = false, accessToken = "", proxyOptions = null, signal) {
  if (!refreshToken) return null;
  signal?.throwIfAborted();
  return dedupRefresh(isCn ? "autoclaw-cn" : "autoclaw", refreshToken, async () => {
    const part = refreshToken.split(".")[1];
    let deviceId = "";
    try {
      deviceId = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).device_id || "";
    } catch {}
    const body = JSON.stringify({ source_id: "autoclaw", device_id: deviceId, refresh_token: refreshToken });
    const isSms = /^agent/i.test(String((() => {
      try {
        return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).source_id || "";
      } catch { return ""; }
    })()));
    const bases = isSms
      ? ["https://autoglm-api.zhipuai.cn", "https://autoglm-api.autoglm.ai"]
      : ["https://autoglm-api.autoglm.ai", "https://autoglm-api.zhipuai.cn"];
    let lastMsg = "";
    for (const base of bases) {
      for (const path of ["/userapi/v1/refresh", "/userapi/v1/agent-refresh"]) {
        signal?.throwIfAborted();
        try {
          // ── Client fingerprint (bắt buộc) ──────────────────────────────
          // X-Auth-Sign = MD5(appId&ts&appKey), ts tính bằng GIÂY. Đây là
          // fingerprint của desktop client AutoClaw (appId/appKey nhúng sẵn
          // trong client), upstream dùng nó để nhận ra client chính thức.
          // Thiếu/ sai chữ ký -> code 400002 (rồi mới rơi xuống agent-refresh).
          // `X-Tm` phải là "win": upstream chặn `linux`/`linux-x64` với 403.
          // X-Harness-Type GIỮ "zcode" trên đường userapi (đường chat thì bỏ).
          const ts = String(Math.floor(Date.now() / 1000));
          const sign = createHash("md5").update(`${AUTH_APP_ID}&${ts}&${AUTH_APP_KEY}`).digest("hex");
          const response = await fetchRefresh(base + path, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "*/*",
              "User-Agent": isCn ? "AutoClaw/2.1.0 (win32)" : "AutoClaw/1.18.5 (win32)",
              "X-Version": isCn ? "2.1.0" : "1.18.5",
              "X-Tm": "win",
              "X-Product": "autoclaw",
              "X-Client-Type": "pc",
              "X-Harness-Type": "zcode",
              "X-Lang": "zh-CN",
              "X-Channel": "official",
              "X-Auth-Appid": AUTH_APP_ID,
              "X-Auth-TimeStamp": ts,
              "X-Auth-Sign": sign,
              "X-Trace-Id": randomUUID(),
              // Bearer access token cũ (agent2api gửi kèm). Bỏ tiền tố
              // `Bearer ` trùng nếu có — gửi `Bearer Bearer …` sẽ bị coi là
              // token sai (401 Invalid token).
              ...(() => {
                const bare = String(accessToken || "").replace(/^bearer\s+/i, "").trim();
                return bare ? { authorization: `Bearer ${bare}` } : {};
              })(),
            },
            body,
            ...(signal ? { signal, noAmbiguousRetry: true, redirect: "manual" } : {}),
          }, proxyOptions);
          const data = await response.json().catch(() => null);
          if (data?.code === 0 && data.data?.access_token) {
            const access = String(data.data.access_token).replace(/^bearer /i, "").trim();
            const refresh = String(data.data.refresh_token ?? "").replace(/^bearer /i, "").trim();
            let exp;
            try {
              const p = access.split(".")[1];
              exp = JSON.parse(Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).exp;
            } catch {}
            log?.info?.("TOKEN_REFRESH", "Successfully refreshed AutoClaw token");
            return {
              accessToken: access,
              refreshToken: refresh || refreshToken,
              expiresAt: typeof exp === "number" && exp > 0 ? exp * 1000 - 10 * 60 * 1000 : Date.now() + 5 * 3600 * 1000,
            };
          }
          lastMsg = data?.msg ?? data?.message ?? "code " + data?.code;
          // 400002 says the agent-refresh endpoint is the one; anything else
          // stops the host loop (except the 400000 rotate-again hint).
          if (data?.code !== 400002 && data?.code !== 400000) break;
        } catch (error) {
          if (signal) throw error;
          lastMsg = error.message;
        }
      }
    }
    log?.error?.("TOKEN_REFRESH", "AutoClaw token refresh failed", { error: lastMsg });
    return null;
  });
}

// CodeBuddy-compatible refresh: the token is carried in X-Refresh-Token,
// not a form body. The retained WorkBuddy variants use their own registry
// URLs, client identity, domain, and dedup namespace.
export async function refreshCodebuddyToken(refreshToken, log, provider = "workbuddy", proxyOptions = null) {
  return refreshBuddyToken(provider, refreshToken, log, proxyOptions);
}

export async function refreshCodebuddyIntlToken(refreshToken, log, provider = "workbuddy-ai", proxyOptions = null) {
  return refreshBuddyToken(provider, refreshToken, log, proxyOptions);
}

async function refreshBuddyToken(provider, refreshToken, log, proxyOptions) {
  if (!refreshToken) return null;
  const oauth = PROVIDER_OAUTH[provider];
  if (!oauth?.refreshUrl) {
    log?.warn?.("TOKEN_REFRESH", `No refresh URL configured for provider: ${provider}`);
    return null;
  }
  return dedupRefresh(provider, refreshToken, async () => {
    const response = await fetchRefresh(oauth.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": oauth.userAgent,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": new URL(oauth.baseUrl || oauth.refreshUrl).host,
        "X-Refresh-Token": refreshToken,
        "X-Auth-Refresh-Source": "plugin",
        "X-Product": "SaaS",
      },
      body: "{}",
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", `Failed to refresh ${provider} token`, {
        status: response.status,
        error: errorText,
      });
      return null;
    }

    const data = await response.json();
    if (data.code !== 0 || !data.data?.accessToken) {
      log?.error?.("TOKEN_REFRESH", `${provider} token refresh returned no token`, {
        code: data.code,
        msg: data.msg,
      });
      return null;
    }

    log?.info?.("TOKEN_REFRESH", `Successfully refreshed ${provider} token`, {
      hasNewAccessToken: !!data.data.accessToken,
      hasNewRefreshToken: !!data.data.refreshToken,
      expiresIn: data.data.expiresIn,
    });

    return {
      accessToken: data.data.accessToken,
      refreshToken: data.data.refreshToken || refreshToken,
      expiresIn: data.data.expiresIn,
    };
  }, log);
}
