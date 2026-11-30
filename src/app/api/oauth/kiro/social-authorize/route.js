import { NextResponse } from "next/server";
import { generatePKCE } from "@/lib/oauth/utils/pkce";
import { KiroService } from "@/lib/oauth/services/kiro";
import { rememberSocialSession } from "@/lib/oauth/kiroRoutes";

export async function GET(request) {
  const provider = new URL(request.url).searchParams.get("provider");
  if (!["google", "github"].includes(provider)) return NextResponse.json({ error: "Invalid social provider" }, { status: 400 });
  const { codeVerifier, codeChallenge, state } = generatePKCE();
  rememberSocialSession(state, provider, codeVerifier);
  const authUrl = new KiroService().buildSocialLoginUrl(provider, codeChallenge, state);
  return NextResponse.json({ authUrl, state, codeVerifier, codeChallenge, provider }, { headers: { "Cache-Control": "no-store" } });
}
