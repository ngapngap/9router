import { createProviderConnection } from "@/models";
import { extractCodexAccountInfo } from "./providerHelpers.js";

const bearer = value => typeof value === "string" && value.length <= 16_384 && /^[!-~]+$/.test(value);
const name = value => typeof value === "string" && value.length <= 128 ? value.trim() : "";

export async function importCodexAccount(input, allowRefresh) {
  if (!input || !bearer(input.accessToken) ||
      (allowRefresh && [input.refreshToken, input.idToken].some(value => value != null && !bearer(value)))) return null;
  const refreshToken = allowRefresh ? input.refreshToken : undefined;
  const idToken = allowRefresh ? input.idToken : undefined;
  const { email, ...account } = extractCodexAccountInfo(idToken || input.accessToken);
  const authType = refreshToken ? "oauth" : "access_token";
  const result = await createProviderConnection({
    provider: "codex", allowOverwrite: false, authType, accessToken: input.accessToken, refreshToken, idToken,
    name: name(input.name) || email || "ChatGPT Access Token", email,
    providerSpecificData: { ...account, authMethod: authType },
    lastRefreshAt: refreshToken ? new Date().toISOString() : undefined,
    testStatus: "unknown",
  });
  return { id: result.id };
}
