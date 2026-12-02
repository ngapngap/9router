import { NextResponse } from "next/server";
import { getShutdownHooks } from "@/lib/shutdownHooks.js";
import { headers } from "next/headers";

export async function POST() {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json({ success: false, message: "Not allowed in production" }, { status: 403 });
  }

  const secret = process.env.SHUTDOWN_SECRET;
  const authorization = (await headers()).get("authorization");

  if (!secret || authorization !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  }

  const response = NextResponse.json({ success: true, message: "Shutting down..." });

  setTimeout(() => {
    const { shutdown } = getShutdownHooks();
    if (shutdown) void shutdown();
    else process.exit(0);
  }, 500);

  return response;
}

