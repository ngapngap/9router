import { randomUUID } from "node:crypto";
import { getProviderConnectionById } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { ensureOutboundProxyInitialized } from "@/lib/network/initOutboundProxy";
import { codexJson, getCodexAdminSession } from "@/lib/oauth/utils/server.js";
import { requestCodexResetCredit } from "open-sse/services/usage/codex.js";
import { refreshAndUpdateCredentials } from "../route.js";

async function handle(request, { params }, consume) {
  if (!await getCodexAdminSession(request)) return codexJson({ error: "Administrator session required." }, 401);
  try {
    const { connectionId } = await params;
    let connection = await getProviderConnectionById(connectionId);
    if (connection?.provider !== "codex" || !["oauth", "access_token"].includes(connection.authType)) {
      return codexJson({ error: "Codex connection not found." }, 404);
    }
    if (!await ensureOutboundProxyInitialized()) return codexJson({ error: "Outbound routing unavailable." }, 503);
    const route = await resolveConnectionProxyConfig(connection.providerSpecificData);
    if (route.source === "error") return codexJson({ error: "Outbound routing unavailable." }, 503);
    if (connection.refreshToken) ({ connection } = await refreshAndUpdateCredentials(connection, false, route));
    if (!connection.accessToken) return codexJson({ error: "Reauthorize the Codex connection." }, 401);
    const redeemRequestId = consume ? randomUUID() : null;
    const call = () => requestCodexResetCredit(connection.accessToken, route, connection.providerSpecificData, redeemRequestId);
    let result = await call();
    // Retry only a definitive auth rejection, with the same server-generated redemption ID.
    if (result.status === 401 && connection.refreshToken) {
      ({ connection } = await refreshAndUpdateCredentials(connection, true, route));
      result = await call();
    }
    if (result.status === 401) return codexJson({ error: "Reauthorize the Codex connection." }, 401);
    if (result.code === "no_credit") return codexJson({ reset: false, code: "no_credit" }, 409);
    if (result.code === "reset") return codexJson({ reset: true, windows_reset: result.windowsReset });
    if (!consume && result.availableCount !== undefined) return codexJson({ availableCount: result.availableCount });
    return codexJson({ error: "Codex reset credits are temporarily unavailable." }, 502);
  } catch { return codexJson({ error: "Codex reset credits are temporarily unavailable." }, 502); }
}

export const GET = (request, context) => handle(request, context, false);
export const POST = (request, context) => handle(request, context, true);
