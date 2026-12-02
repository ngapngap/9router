import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { validatePastedToken } from "@/lib/oauth/providers/autoclaw";

/**
 * POST /api/oauth/autoclaw/bulk-import
 * Bulk import AutoClaw account JSON objects in one call — typically the
 * agent2api gateway export files (format: "agent2api-account"), one object
 * per file, or a JSON array of them.
 *
 * Body accepts any of:
 *   - Array:            [{...}, {...}]
 *   - Single:           {...}
 *   - Wrapped:          { accounts: [{...}, ...] }
 *
 * Recognized per item (agent2api export field names included):
 *   accessToken | token   — required; the client's access JWT
 *   refreshToken          — recommended; enables permanent rotation
 *   expiresAt | tokenExpiresAt | expiresAt (ms number or ISO)
 *   email | name          — display identity (falls back to the JWT jti)
 *   uid | userId          — stored in providerSpecificData.uid
 *   deviceId              — stored in providerSpecificData.deviceId
 *
 * Tokens are NEVER echoed back in the response.
 */

function toIsoExpires(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number" && raw > 0) {
    // Agent2api exports epoch ms (tokenExpiresAt / expiresAt)
    return new Date(raw > 1e12 ? raw : raw * 1000).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) return toIsoExpires(asNum);
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return undefined;
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch (err) {
    return NextResponse.json(
      { error: `Invalid JSON body: ${err.message}` },
      { status: 400 },
    );
  }

  let accounts;
  if (Array.isArray(body)) {
    accounts = body;
  } else if (body && typeof body === "object" && Array.isArray(body.accounts)) {
    accounts = body.accounts;
  } else if (body && typeof body === "object") {
    accounts = [body];
  } else {
    accounts = null;
  }

  if (!Array.isArray(accounts) || accounts.length === 0) {
    return NextResponse.json(
      { error: "No accounts provided" },
      { status: 400 },
    );
  }

  const results = [];
  let success = 0;
  let failed = 0;

  // SERIAL loop — createProviderConnection assigns MAX(priority)+1 per insert;
  // parallel calls would race on priority assignment.
  for (let i = 0; i < accounts.length; i++) {
    const raw = accounts[i];
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("Item is not an object");
      }

      const access = raw.accessToken ?? raw.token;
      if (!access || typeof access !== "string") {
        throw new Error("Missing accessToken");
      }

      // validatePastedToken strips a bearer prefix, checks the JWT shape and
      // derives expiresAt (exp claim −10 min skew) + the account name (jti).
      const tokenData = validatePastedToken(access, raw.refreshToken ?? "");

      // Prefer the export's own expiry (tokenExpiresAt/expiresAt, ms) when
      // present; otherwise fall back to the JWT-derived one.
      const exportedExpires =
        toIsoExpires(raw.tokenExpiresAt) ?? toIsoExpires(raw.expiresAt);
      const expiresAt = exportedExpires ?? new Date(tokenData.expiresAt).toISOString();

      const displayName = raw.email ?? raw.name ?? tokenData.accountId;
      const uid =
        raw.uid ?? raw.userId ?? (tokenData.uid !== undefined ? tokenData.uid : undefined);

      const providerSpecificData = {
        authMethod: "oauth",
        ...(uid !== undefined && uid !== null ? { uid: String(uid) } : {}),
        ...(raw.deviceId ? { deviceId: String(raw.deviceId) } : {}),
        // Keep the gateway's region hint (intl / cn) for diagnostics; the
        // refresh flow already probes both endpoints itself.
        ...(raw.region ? { region: String(raw.region) } : {}),
      };

      const created = await createProviderConnection({
        provider: "autoclaw",
        authType: "oauth",
        accessToken: tokenData.access,
        refreshToken: tokenData.refresh || null,
        expiresAt,
        email: null,
        displayName,
        providerSpecificData,
        testStatus: "active",
        lastRefreshAt: new Date().toISOString(),
      });

      results.push({ index: i, ok: true, id: created.id, name: created.name });
      success++;
    } catch (e) {
      results.push({ index: i, ok: false, error: e.message || "Unknown error" });
      failed++;
    }
  }

  return NextResponse.json({ success, failed, results });
}
