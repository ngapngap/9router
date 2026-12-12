import { expect, it, vi } from "vitest";
import { startCodexSignIn, completeCodexSignIn, importCodexToken, parseCodexBulkImport, submitCodexBulkImport, resetCodexCredits } from "../../src/app/(dashboard)/dashboard/providers/[id]/codexDashboard.js";

it("starts dashboard consent and submits the pasted callback without reading a verifier", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ authUrl: "https://auth.openai.com/oauth/authorize?state=fixture" }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  expect(await startCodexSignIn(fetcher)).toContain("state=fixture");
  expect(fetcher).toHaveBeenNthCalledWith(1, "/api/oauth/codex/authorize", { cache: "no-store" });
  const callbackUrl = "http://localhost:1455/auth/callback?code=synthetic&state=fixture";
  expect(await completeCodexSignIn(` ${callbackUrl} `, fetcher)).toEqual({ success: true });
  expect(fetcher).toHaveBeenNthCalledWith(2, "/api/oauth/codex/exchange", expect.objectContaining({
    method: "POST", body: JSON.stringify({ callbackUrl }),
  }));
});

it("rejects untrusted authorization links and tells signed-out administrators how to recover", async () => {
  await expect(startCodexSignIn(async () => Response.json({ authUrl: "https://elsewhere.invalid/oauth/authorize" })))
    .rejects.toThrow("Invalid Codex authorization URL");
  await expect(importCodexToken("private", async () => new Response("private", { status: 401 })))
    .rejects.toThrow("Sign in as dashboard administrator first");
});

it("submits bulk import and reset operations only to same-origin dashboard API paths", async () => {
  const accounts = parseCodexBulkImport('{"accounts":[{"accessToken":"fixture"}]}');
  expect(parseCodexBulkImport("not json")).toBeNull();
  expect(parseCodexBulkImport('[null]')).toBeNull();
  expect(parseCodexBulkImport(JSON.stringify(new Array(51).fill({})))).toBeNull();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ success: 1, failed: 0 }))
    .mockResolvedValueOnce(Response.json({ reset: true }));
  expect(await submitCodexBulkImport(accounts, fetcher)).toEqual({ success: 1, failed: 0 });
  expect(fetcher).toHaveBeenNthCalledWith(1, "/api/oauth/codex/bulk-import", expect.objectContaining({ body: JSON.stringify({ accounts }) }));
  expect(await resetCodexCredits("c/1", fetcher)).toEqual({ reset: true });
  expect(fetcher).toHaveBeenNthCalledWith(2, "/api/usage/c%2F1/codex-reset-credits", expect.objectContaining({ method: "POST" }));
});
