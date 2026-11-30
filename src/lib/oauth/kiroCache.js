import { open, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Never follow cache-file symlinks or accept linked registration paths.
async function readCacheJson(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid cache file");
    return JSON.parse(await handle.readFile("utf8"));
  } finally { await handle.close(); }
}
export async function detectKiroToken() {
  const cache = join(homedir(), ".aws", "sso", "cache");
  let files;
  try { files = await readdir(cache); } catch { return null; }
  files = files.filter((name) => /^[A-Za-z0-9_-]+\.json$/.test(name)).slice(0, 256);
  files.sort((a, b) => Number(b === "kiro-auth-token.json") - Number(a === "kiro-auth-token.json"));
  for (const file of files) {
    try {
      const data = await readCacheJson(join(cache, file));
      if (typeof data.refreshToken !== "string" || !data.refreshToken.startsWith("aorAAAAAG")) continue;
      let client = {};
      if (typeof data.clientIdHash === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(data.clientIdHash)) {
        try { client = await readCacheJson(join(cache, `${data.clientIdHash}.json`)); } catch { /* Manual import remains available. */ }
      }
      const region = typeof data.region === "string" ? data.region : "us-east-1";
      return { refreshToken: data.refreshToken, region, authMethod: data.authMethod === "builder-id" ? "builder-id" : "idc", ...(typeof client.clientId === "string" && typeof client.clientSecret === "string" ? { clientId: client.clientId, clientSecret: client.clientSecret } : {}), ...(typeof data.profileArn === "string" ? { profileArn: data.profileArn } : {}) };
    } catch { /* Ignore unreadable or invalid cache files. */ }
  }
  return null;
}
