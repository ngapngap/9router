import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

const BASE64_BLOCK_SIZE = 4;

export function decodeJwtPayload(jwt) {
  try {
    if (typeof jwt !== "string") return null;
    const parts = jwt.split(".");
    if (parts.length !== 3 || !parts[1]) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padding = (BASE64_BLOCK_SIZE - (base64.length % BASE64_BLOCK_SIZE)) % BASE64_BLOCK_SIZE;
    return JSON.parse(Buffer.from(base64 + "=".repeat(padding), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function extractEmailFromAccessToken(accessToken) {
  const payload = decodeJwtPayload(accessToken);
  return payload?.email || payload?.preferred_username || payload?.sub || undefined;
}

export async function fetchKiroProfileArn(accessToken, region = "us-east-1", proxyOptions = null) {
  if (!accessToken) return null;
  const { assertValidAwsRegion } = await import("./constants/oauth.js");
  assertValidAwsRegion(region);
  try {
    const response = await proxyAwareFetch(`https://codewhisperer.${region}.amazonaws.com/ListAvailableProfiles`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ maxResults: 10 }),
    }, proxyOptions);
    if (!response.ok) return null;
    const data = await response.json();
    return data.profiles?.find((profile) => typeof profile?.arn === "string" && profile.arn.trim())?.arn?.trim() || null;
  } catch {
    return null;
  }
}

export { decodeJwtPayload as decodeKiroJwtPayload };

// Display and upstream account metadata only; decoding is not authentication.
export function extractCodexAccountInfo(token) {
  const payload = decodeJwtPayload(token);
  const auth = payload?.["https://api.openai.com/auth"];
  const profile = payload?.["https://api.openai.com/profile"];
  const text = value => typeof value === "string" && value.length <= 254 && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
  return Object.fromEntries(Object.entries({
    email: text(profile?.email || payload?.email),
    chatgptAccountId: text(auth?.chatgpt_account_id),
    chatgptPlanType: text(auth?.chatgpt_plan_type),
  }).filter(([, value]) => !!value));
}
