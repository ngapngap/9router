import { ensureOutboundProxyInitialized } from "@/lib/network/initOutboundProxy";
import { CODEX_CONFIG } from "../constants/oauth.js";
import { extractCodexAccountInfo } from "../providerHelpers.js";

export default {
  config: CODEX_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl(config, redirectUri, state, codeChallenge) {
    const url = new URL(config.authorizeUrl);
    url.search = new URLSearchParams({
      response_type: "code", client_id: config.clientId, redirect_uri: redirectUri,
      scope: config.scope, state, code_challenge: codeChallenge,
      code_challenge_method: config.codeChallengeMethod,
    });
    return url.toString();
  },
  async exchangeToken(config, code, redirectUri, codeVerifier) {
    if (!await ensureOutboundProxyInitialized()) throw new Error("Outbound routing unavailable");
    const response = await fetch(config.tokenUrl, {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: config.clientId,
        code, redirect_uri: redirectUri, code_verifier: codeVerifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("OAuth token exchange failed");
    const tokens = await response.json();
    if (typeof tokens.access_token !== "string" || !tokens.access_token) throw new Error("OAuth access token missing");
    const { email, ...providerSpecificData } = extractCodexAccountInfo(tokens.id_token || tokens.access_token);
    return {
      accessToken: tokens.access_token, refreshToken: tokens.refresh_token, idToken: tokens.id_token,
      expiresIn: tokens.expires_in, lastRefreshAt: new Date().toISOString(), email, providerSpecificData,
    };
  },
};
