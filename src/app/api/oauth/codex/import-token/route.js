import { codexJson, getCodexAdminSession, readCodexJson } from "@/lib/oauth/utils/server.js";
import { importCodexAccount } from "@/lib/oauth/codexImport.js";

export async function POST(request) {
  if (!await getCodexAdminSession(request)) return codexJson({ error: "Administrator session required." }, 401);
  const input = await readCodexJson(request, 32 * 1024);
  try {
    const connection = await importCodexAccount(input, false);
    if (!connection) return codexJson({ error: "Invalid access token." }, 400);
    return codexJson({ success: true, connection });
  } catch { return codexJson({ error: "Unable to save Codex connection." }, 500); }
}
