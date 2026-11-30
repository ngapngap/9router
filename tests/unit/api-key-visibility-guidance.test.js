import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const oldGuidance = "This is the only time you will see this key. Store it securely.";
const guidance = "Store this key securely. You can view or copy it later from the API Keys list.";
const source = readFileSync(
  new URL("../../src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js", import.meta.url),
  "utf-8"
);

describe("API key visibility guidance source verification", () => {
  it("explains that created keys remain available in the API Keys list", () => {
    const modal = source.match(/title="API Key Created"[\s\S]*?<\/Modal>/)?.[0];
    expect(modal).toBeDefined();
    expect(modal).toContain(guidance);
    expect(modal).not.toContain(oldGuidance);
  });

  it("retains the list's reveal and copy controls", () => {
    expect(source).toContain("visibleKeys.has(key.id) ? key.key : maskKey(key.key)");
    expect(source).toContain("onClick={() => toggleKeyVisibility(key.id)}");
    expect(source).toContain("onClick={() => copy(key.key, key.id)}");
  });
});
