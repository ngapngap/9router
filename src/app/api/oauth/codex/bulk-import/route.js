import { codexJson, getCodexAdminSession, readCodexJson } from "@/lib/oauth/utils/server.js";
import { importCodexAccount } from "@/lib/oauth/codexImport.js";

export async function POST(request) {
  if (!await getCodexAdminSession(request)) return codexJson({ error: "Administrator session required." }, 401);
  const body = await readCodexJson(request);
  const accounts = Array.isArray(body) ? body : body?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length > 50) {
    return codexJson({ error: "Provide between 1 and 50 Codex accounts." }, 400);
  }
  const results = [];
  for (const [index, item] of accounts.entries()) {
    try {
      const saved = await importCodexAccount(item, true);
      results.push(saved ? { index, ok: true, id: saved.id } : { index, ok: false, error: "Invalid credential record." });
    } catch { results.push({ index, ok: false, error: "Unable to save Codex connection." }); }
  }
  const success = results.filter(result => result.ok).length;
  return codexJson({ success, failed: results.length - success, results });
}
