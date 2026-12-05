import { isTrustedPipeCallback } from "@/lib/auth/trustedPeer.js";
import { handlePipeUsage } from "@/lib/goPipe/usage.mjs";

export const runtime = "nodejs";

export async function POST(request) {
  if (!isTrustedPipeCallback(request, "/internal/usage")) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return handlePipeUsage(request);
}
