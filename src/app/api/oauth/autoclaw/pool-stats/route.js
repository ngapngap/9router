import { NextResponse } from "next/server";
import { isAuthenticated } from "@/dashboardGuard";
import { hasValidImportToken } from "@/dashboardGuard";
import { getProviderConnections } from "@/models";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * GET /api/oauth/autoclaw/pool-stats
 *
 * Pool summary for the AutoClaw import flow — call it with the SAME dedicated
 * import token as bulk-import (Authorization: Bearer <import-token>) or a
 * dashboard session. Returns counts only; never echoes tokens or IDs.
 *
 *   { provider: "autoclaw", total, active, inactive, byTestStatus: {...} }
 */
export async function GET(request) {
  const authorized =
    (await hasValidImportToken(request)) || (await isAuthenticated(request));
  if (!authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const connections = await getProviderConnections({ provider: "autoclaw" });
  const rows = connections;

  const byTestStatus = {};
  let active = 0;
  for (const row of rows) {
    const status = row.testStatus || "unknown";
    byTestStatus[status] = (byTestStatus[status] || 0) + 1;
    if (row.isActive) active += 1;
  }

  return NextResponse.json(
    {
      provider: "autoclaw",
      total: rows.length,
      active,
      inactive: rows.length - active,
      byTestStatus,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
