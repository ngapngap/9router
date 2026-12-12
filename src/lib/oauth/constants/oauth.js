/**
 * OAuth Configuration Constants — static data lives in the registry, re-exported here for consumers.
 * Retained OAuth provider configuration; URLs are sourced from provider registry.
 */
import { PROVIDER_OAUTH, PROVIDERS as REGISTRY_PROVIDERS } from "open-sse/providers/index.js";

// WorkBuddy and WorkBuddy AI — the desktop app's sign-in: the same flow
// with its own platform and User-Agent.
export const WORKBUDDY_CONFIG = { ...PROVIDER_OAUTH["workbuddy"] };
export const WORKBUDDY_AI_CONFIG = { ...PROVIDER_OAUTH["workbuddy-ai"] };

// GLM Coding (Z.ai) OAuth — ZCode CLI polling flow (NOT PKCE): init mints a
// one-off poll token, the browser opens the server-generated authorize_url,
// poll/ready returns the tokens. The Z.AI OAuth token is then exchanged for a
// platform business JWT and finally a long-lived coding-plan API key (no
// refresh grant).
export const GLM_OAUTH_CONFIG = { ...PROVIDER_OAUTH["glm"] };
export const CODEX_CONFIG = { ...PROVIDER_OAUTH.codex };
export const KIRO_CONFIG = { ...PROVIDER_OAUTH["kiro"] };
export const KILOCODE_CONFIG = { ...PROVIDER_OAUTH["kilocode"] };
export const KIMI_CONFIG = {
  ...PROVIDER_OAUTH["kimi"],
  clientId: process.env.KIMI_CODING_OAUTH_CLIENT_ID || process.env.KIMI_OAUTH_CLIENT_ID ||
    REGISTRY_PROVIDERS["kimi"]?.clientId || PROVIDER_OAUTH["kimi"]?.clientId,
};
export const KIMI_CODING_CONFIG = KIMI_CONFIG;

// Validate before interpolating a region into an AWS hostname (SSRF protection).
export const AWS_REGION_PATTERN = /^[a-z]{2}-[a-z]+-\d{1,2}$/;
export function assertValidAwsRegion(region) {
  if (typeof region !== "string" || !AWS_REGION_PATTERN.test(region)) throw new Error("Invalid region");
  return region;
}
