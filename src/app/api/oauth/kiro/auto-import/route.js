import { NextResponse } from "next/server";
import { detectKiroToken } from "@/lib/oauth/kiroCache";
import { importKiroToken } from "@/lib/oauth/kiroRoutes";

// Detection returns metadata only; secrets never leave the server-side cache.
export async function GET() {
  const token = await detectKiroToken();
  return NextResponse.json(token ? { found: true, region: token.region, authMethod: token.authMethod } : { found: false }, { headers: { "Cache-Control": "no-store" } });
}
export async function POST() {
  try {
    const token = await detectKiroToken();
    if (!token) return NextResponse.json({ error: "No Kiro cache token found. Sign in with the Kiro client first." }, { status: 404 });
    return NextResponse.json({ success: true, connection: await importKiroToken(token) });
  } catch { return NextResponse.json({ error: "Unable to import the detected Kiro token." }, { status: 400 }); }
}
