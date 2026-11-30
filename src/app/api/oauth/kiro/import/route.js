import { NextResponse } from "next/server";
import { importKiroToken } from "@/lib/oauth/kiroRoutes";

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (!body || typeof body.refreshToken !== "string" || !body.refreshToken.trim()) return NextResponse.json({ error: "Refresh token is required" }, { status: 400 });
  try {
    const connection = await importKiroToken(body);
    return NextResponse.json({ success: true, connection });
  } catch { return NextResponse.json({ error: "Unable to import Kiro token. Check the token and device client settings." }, { status: 400 }); }
}
