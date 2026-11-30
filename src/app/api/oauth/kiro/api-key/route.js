import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { KiroService } from "@/lib/oauth/services/kiro";
import { safeKiroConnection } from "@/lib/oauth/kiroRoutes";

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
  const { apiKey, region = "us-east-1" } = body || {};
  if (typeof apiKey !== "string" || !apiKey.trim() || apiKey.length > 16384) return NextResponse.json({ error: "API key is required" }, { status: 400 });
  try {
    const result = await new KiroService().validateApiKey(apiKey, region);
    const connection = await createProviderConnection({ provider: "kiro", authType: "api_key", accessToken: result.accessToken || apiKey.trim(), apiKey: apiKey.trim(), providerSpecificData: { authMethod: "api_key", region }, testStatus: "active" });
    return NextResponse.json({ success: true, connection: safeKiroConnection(connection) });
  } catch { return NextResponse.json({ error: "Kiro API key validation failed." }, { status: 400 }); }
}
