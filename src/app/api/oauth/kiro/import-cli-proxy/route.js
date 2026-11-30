import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { normalizeKiroExternalIdpAuth } from "@/lib/oauth/kiroExternalIdp";
import { safeKiroConnection } from "@/lib/oauth/kiroRoutes";

export async function POST(request) {
  try {
    const body = await request.json();
    const tokens = normalizeKiroExternalIdpAuth(body?.cliProxyAuth ?? body?.auth ?? body?.json ?? body);
    const connection = await createProviderConnection({ provider: "kiro", authType: "oauth", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt, email: tokens.email || null, providerSpecificData: tokens.providerSpecificData, testStatus: "active" });
    return NextResponse.json({ success: true, connection: safeKiroConnection(connection) });
  } catch { return NextResponse.json({ error: "Invalid Kiro external identity provider credentials." }, { status: 400 }); }
}
