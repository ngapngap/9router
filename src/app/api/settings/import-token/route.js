import { NextResponse } from "next/server";
import crypto from "node:crypto";
import { getSettings, updateSettings } from "@/lib/localDb";
import { isAuthenticated } from "@/dashboardGuard";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * Bootstrap / rotate the dedicated AutoClaw bulk-import token.
 *
 * The token is the ONLY non-cookie credential that opens
 * POST /api/oauth/autoclaw/bulk-import (see dashboardGuard.js IMPORT_PATH).
 * Settings stores sha256(token) — the plaintext is returned exactly once,
 * here, and is never readable afterwards. Rotation revokes the old token.
 *
 * Auth: dashboard session (cookie) or local CLI token — same gate as the
 * rest of the management API. Bearer API keys are deliberately rejected:
 * the whole point of this token is to be separate from the chat key.
 */
export async function POST(request) {
  if (!(await isAuthenticated(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Random 32 bytes → 43-char url-safe base64. No user-supplied entropy.
  const token = crypto.randomBytes(32).toString("base64url");
  const importTokenHash = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");

  await updateSettings({ importTokenHash });

  return NextResponse.json(
    {
      token, // shown once — never stored in plaintext
      tokenHash: importTokenHash,
      usage:
        "curl -X POST <base>/api/oauth/autoclaw/bulk-import -H 'Authorization: Bearer <token>' -d @accounts.json",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET() {
  const settings = await getSettings();
  return NextResponse.json(
    {
      configured:
        typeof settings.importTokenHash === "string" &&
        settings.importTokenHash.length === 64,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(request) {
  if (!(await isAuthenticated(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  await updateSettings({ importTokenHash: null });
  return NextResponse.json({ revoked: true });
}
