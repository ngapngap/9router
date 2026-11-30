import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { KiroService } from "@/lib/oauth/services/kiro";
import { safeKiroConnection, takeSocialSession } from "@/lib/oauth/kiroRoutes";

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
  const { provider, code, codeVerifier, state } = body || {};
  if (!["google", "github"].includes(provider) || typeof code !== "string" || !code || code.length > 4096 || !takeSocialSession(state, provider, codeVerifier)) {
    return NextResponse.json({ error: "Invalid or expired social sign-in session. Please restart sign-in." }, { status: 400 });
  }
  try {
    const service = new KiroService();
    const tokens = await service.exchangeSocialCode(code, codeVerifier);
    if (!tokens.accessToken) throw new Error("No access token");
    const connection = await createProviderConnection({
      provider: "kiro", authType: "oauth", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken || null,
      expiresAt: new Date(Date.now() + (Number(tokens.expiresIn) > 0 ? Number(tokens.expiresIn) : 3600) * 1000).toISOString(),
      email: service.extractEmailFromJWT(tokens.accessToken) || null,
      providerSpecificData: { profileArn: tokens.profileArn || null, region: "us-east-1", authMethod: "social", provider: provider === "google" ? "Google" : "Github" }, testStatus: "active",
    });
    return NextResponse.json({ success: true, connection: safeKiroConnection(connection) });
  } catch { return NextResponse.json({ error: "Unable to complete Kiro social sign-in." }, { status: 502 }); }
}
