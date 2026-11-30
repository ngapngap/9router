import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn(), default: vi.fn() }));

import { PROVIDERS } from "open-sse/config/providers.js";
import { getExecutor, hasSpecializedExecutor } from "open-sse/executors/index.js";
import { WorkBuddyExecutor, WorkBuddyAiExecutor } from "open-sse/executors/workbuddy.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

// Retained WorkBuddy desktops channel-check three independent conversation ids,
// their own UA/domain, and the authenticated account's uid. The retired
// CodeBuddy hook's X-Request-ID/equality contract does not apply to this path.
const REQUIRED = ["X-Conversation-ID", "X-Conversation-Request-ID", "X-Conversation-Message-ID"];
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CREDS = { accessToken: "TESTTOKEN", apiKey: null, providerSpecificData: { uid: "account-uid" } };
const RETAINED = [
  { id: "workbuddy", domain: "copilot.tencent.com", Executor: WorkBuddyExecutor },
  { id: "workbuddy-ai", domain: "www.workbuddy.ai", Executor: WorkBuddyAiExecutor },
];

function buildHeaders(id, credentials = CREDS, stream = true) {
  return getExecutor(id).buildHeaders(credentials, stream, PROVIDERS[id].baseUrl, "deepseek-v4.1-flash", {});
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected live fetch"); }));
});
afterEach(() => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(proxyAwareFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("retained WorkBuddy channel headers", () => {
  it("does not revive the deleted CodeBuddy provider ids", () => {
    expect(PROVIDERS["codebuddy-cn"]).toBeUndefined();
    expect(PROVIDERS["codebuddy-intl"]).toBeUndefined();
  });

  describe.each(RETAINED)("$id", ({ id, domain, Executor }) => {
    it("uses its specialized WorkBuddy channel executor and retained bearer descriptor", () => {
      expect(hasSpecializedExecutor(id)).toBe(true);
      expect(getExecutor(id)).toBeInstanceOf(Executor);
      expect(PROVIDERS[id].auth).toEqual({ combined: true, header: "Authorization", scheme: "bearer" });
      expect(PROVIDERS[id].baseUrl).toBe(`https://${domain}/v2/chat/completions`);
    });

    it.each([false, true])("sends all three independent UUIDv4 channel ids when stream=%s", (stream) => {
      const headers = buildHeaders(id, CREDS, stream);
      for (const key of REQUIRED) expect(headers[key], `${id} must send ${key}`).toMatch(UUID_V4);
      expect(new Set(REQUIRED.map((key) => headers[key])).size).toBe(REQUIRED.length);
      expect(headers).not.toHaveProperty("X-Request-ID");
    });

    it.each([false, undefined])("forces the upstream wire body to stream when client stream=%s", (stream) => {
      const body = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hello" }] };
      if (stream !== undefined) body.stream = stream;
      expect(getExecutor(id).transformRequest("deepseek-v4.1-flash", body, stream, CREDS).stream).toBe(true);
    });

    it("preserves the official desktop channel headers and provider-specific domain", () => {
      expect(buildHeaders(id)).toMatchObject({
        "Content-Type": "application/json",
        "User-Agent": "WorkBuddy/5.5.6",
        "X-Product": "SaaS",
        "X-IDE-Type": "WorkBuddy",
        "X-IDE-Name": "WorkBuddy",
        "X-IDE-Version": "5.5.6",
        "X-Requested-With": "XMLHttpRequest",
        "X-Agent-Intent": "craft",
        "X-Agent-Purpose": "conversation",
        "X-Agent-Type": "main",
        "X-Domain": domain,
      });
    });

    it("binds the channel request to the saved uid", () => {
      expect(buildHeaders(id)["X-User-Id"]).toBe("account-uid");
      expect(buildHeaders(id, { ...CREDS, providerSpecificData: { uid: "second-account" } })["X-User-Id"]).toBe("second-account");
    });

    it("does not invent an account uid when none was saved", () => {
      expect(buildHeaders(id, { accessToken: "TESTTOKEN", apiKey: null })).not.toHaveProperty("X-User-Id");
    });

    it("keeps bearer authentication intact after adding the channel fields", () => {
      expect(buildHeaders(id).Authorization).toBe("Bearer TESTTOKEN");
      expect(buildHeaders(id, { apiKey: "SAVEDKEY", providerSpecificData: {} }).Authorization).toBe("Bearer SAVEDKEY");
    });

    it("issues fresh conversation, turn and message ids on every request", () => {
      const first = buildHeaders(id);
      const second = buildHeaders(id);
      for (const key of REQUIRED) expect(second[key], key).not.toBe(first[key]);
      expect(new Set([...REQUIRED.map((key) => first[key]), ...REQUIRED.map((key) => second[key])]).size).toBe(6);
    });
  });
});
