import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings } from "@/lib/localDb";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession";

export async function GET() {
  try {
    const settings = await getSettings();
    const cookieStore = await cookies();
    const session = await getDashboardAuthSession(cookieStore.get("auth_token")?.value);
    const requireLogin = settings.requireLogin !== false;

    return NextResponse.json({
      requireLogin,
      authMode: "password",
      hasPassword: !!settings.password,
      displayName: "Password user",
      loginMethod: "Password",
      authenticated: !!session,
    });
  } catch {
    return NextResponse.json({
      requireLogin: true,
      authMode: "password",
      hasPassword: false,
      displayName: "Password user",
      loginMethod: "Password",
      authenticated: false,
    });
  }
}
