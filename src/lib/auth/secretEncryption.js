import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir";

/**
 * Machine-bound encryption for revealable secrets (import token plaintext).
 * Key lives in DATA_DIR/secret-encryption-key (0600, generated on first use) —
 * an attacker with a DB dump alone cannot recover the plaintext; they need
 * filesystem access, which already implies full compromise.
 */

const KEY_FILE = path.join(DATA_DIR, "secret-encryption-key");
const VERSION = "v1";

let cachedKey = null;

function loadKey() {
  if (cachedKey) return cachedKey;
  try {
    const existing = fs.readFileSync(KEY_FILE, "utf8").trim();
    if (existing.length === 64) {
      cachedKey = Buffer.from(existing, "hex");
      return cachedKey;
    }
  } catch {}
  const generated = crypto.randomBytes(32);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(KEY_FILE, generated.toString("hex"), { mode: 0o600 });
  cachedKey = generated;
  return cachedKey;
}

// AES-256-GCM → "v1:iv_hex:tag_hex:cipher_hex"
export function encryptSecret(plaintext) {
  if (!plaintext) return null;
  const key = loadKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  return [VERSION, iv.toString("hex"), cipher.getAuthTag().toString("hex"), enc.toString("hex")].join(":");
}

export function decryptSecret(stored) {
  if (!stored || typeof stored !== "string") return null;
  const [version, ivHex, tagHex, cipherHex] = stored.split(":");
  if (version !== VERSION || !ivHex || !tagHex || !cipherHex) return null;
  try {
    const key = loadKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(cipherHex, "hex")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
