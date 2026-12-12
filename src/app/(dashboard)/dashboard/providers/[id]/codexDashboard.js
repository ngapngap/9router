const origin = "https://auth.openai.com";

async function requestJson(path, body, fetcher) {
  const response = await fetcher(path, body === undefined ? { cache: "no-store" } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(response.status === 401 ? "Sign in as dashboard administrator first." : "Codex request failed. Please try again.");
  return response.json();
}

export async function startCodexSignIn(fetcher = fetch) {
  const result = await requestJson("/api/oauth/codex/authorize", undefined, fetcher);
  const url = new URL(result.authUrl);
  if (url.origin !== origin || url.username || url.password || url.pathname !== "/oauth/authorize") throw new Error("Invalid Codex authorization URL.");
  return url.href;
}
export function completeCodexSignIn(callbackUrl, fetcher = fetch) {
  return requestJson("/api/oauth/codex/exchange", { callbackUrl: callbackUrl.trim() }, fetcher);
}
export function importCodexToken(accessToken, fetcher = fetch) {
  return requestJson("/api/oauth/codex/import-token", { accessToken: accessToken.trim() }, fetcher);
}
export function parseCodexBulkImport(raw) {
  try {
    const parsed = JSON.parse(raw);
    const accounts = Array.isArray(parsed) ? parsed : parsed?.accounts ?? [parsed];
    return Array.isArray(accounts) && accounts.length > 0 && accounts.length <= 50 &&
      accounts.every(item => item && typeof item === "object" && !Array.isArray(item)) ? accounts : null;
  } catch { return null; }
}
export function submitCodexBulkImport(accounts, fetcher = fetch) {
  return requestJson("/api/oauth/codex/bulk-import", { accounts }, fetcher);
}
export function resetCodexCredits(connectionId, fetcher = fetch) {
  return requestJson(`/api/usage/${encodeURIComponent(connectionId)}/codex-reset-credits`, {}, fetcher);
}
