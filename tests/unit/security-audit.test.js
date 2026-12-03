import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// Source paths are repo-relative; vitest runs from tests/, so resolve from the repo root.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

// ============================================================
// AUDIT-002 (#1962): API key masking in usage stats
// ============================================================
describe("AUDIT-002: API key masking", () => {
  const rawKeys = ["sk-audit-alpha-secret-9999", "sk-audit-bravo-secret-9999"];
  const masked = "sk-audit***9999";
  const now = new Date(2026, 10, 30, 12, 0, 0).getTime();
  let tempDir;
  let adapter;
  let usage;
  let directFetch;
  let tempRoot;
  let adapterListeners;
  let originalEmit;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    directFetch = vi.fn().mockRejectedValue(new Error("Live requests are forbidden in AUDIT-002"));
    vi.stubGlobal("fetch", directFetch);
    const os = await import("node:os");
    tempRoot = os.tmpdir();
    tempDir = fs.mkdtempSync(path.join(tempRoot, "9router-audit-002-"));
    const { createNodeSqliteAdapter } = await import("../../src/lib/db/adapters/nodeSqliteAdapter.js");
    const { TABLES, buildCreateTableSql } = await import("../../src/lib/db/schema.js");
    adapterListeners = new Map(["beforeExit", "SIGINT", "SIGTERM"].map((event) => [event, new Set(process.listeners(event))]));
    originalEmit = process.emit;
    adapter = await createNodeSqliteAdapter(path.join(tempDir, "usage.sqlite"));
    process.emit = originalEmit;
    for (const [name, definition] of Object.entries(TABLES)) {
      adapter.exec(buildCreateTableSql(name, definition));
      for (const index of definition.indexes || []) adapter.exec(index);
    }
    // Mock only the DB boundary, so no configured user DB can be opened.
    vi.doMock("../../src/lib/db/driver.js", () => ({ getAdapter: async () => adapter }));
    usage = await import("../../src/lib/db/repos/usageRepo.js");
    for (const [index, apiKey] of rawKeys.entries()) {
      await usage.saveRequestUsage({
        timestamp: new Date(now - (index + 1) * 1000).toISOString(),
        provider: "autoclaw", model: "audit-model", apiKey,
        tokens: { prompt_tokens: (index + 1) * 10, completion_tokens: 5 }, status: "ok",
      });
    }
  });

  afterEach(() => {
    expect(directFetch).not.toHaveBeenCalled();
    adapter?.close();
    if (originalEmit) process.emit = originalEmit;
    for (const [event, previous] of adapterListeners || []) {
      for (const listener of process.listeners(event)) {
        if (!previous.has(listener)) process.removeListener(event, listener);
      }
    }
    for (const timer of Object.values(global._statsEmitTimers || {})) clearTimeout(timer);
    if (tempDir) {
      expect(path.dirname(tempDir)).toBe(tempRoot);
      expect(path.basename(tempDir)).toMatch(/^9router-audit-002-/);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    vi.doUnmock("../../src/lib/db/driver.js");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["today", "24h", "7d", "all"])("serializes safe opaque API key identities without display-mask collisions for %s", async (period) => {
    const stats = await usage.getUsageStats(period);
    const serialized = JSON.stringify(stats);
    for (const rawKey of rawKeys) expect(serialized).not.toContain(rawKey);
    const entries = Object.entries(stats.byApiKey);
    expect(entries).toHaveLength(2);
    expect(entries.map(([, entry]) => entry.promptTokens).sort((a, b) => a - b)).toEqual([10, 20]);
    for (const [opaqueKey, entry] of entries) {
      expect(opaqueKey).toMatch(/^[a-f0-9]{64}$/);
      expect(entry).not.toHaveProperty("apiKey");
      expect(entry.apiKeyMasked).toBe(masked);
      expect(entry.keyName).toBe(masked);
      expect(entry.apiKeyKey).toBe(masked);
    }
  });

  it("returns masked history while private history and rollups retain raw attribution", async () => {
    const history = await usage.getUsageHistory();
    const serialized = JSON.stringify(history);
    for (const rawKey of rawKeys) expect(serialized).not.toContain(rawKey);
    expect(history).toHaveLength(2);
    for (const entry of history) {
      expect(entry).not.toHaveProperty("apiKey");
      expect(entry.apiKeyMasked).toBe(masked);
    }
    expect(adapter.all("SELECT apiKey FROM usageHistory ORDER BY id").map((entry) => entry.apiKey)).toEqual(rawKeys);
    const daily = JSON.parse(adapter.get("SELECT data FROM usageDaily").data);
    expect(Object.values(daily.byApiKey).map((entry) => entry.apiKey)).toEqual(rawKeys);
    for (const rawKey of rawKeys) expect(daily.byApiKey).toHaveProperty(`${rawKey}|audit-model|autoclaw`);
  });
});

// ============================================================
// AUDIT-003 (#1961): Proxy URL validation
// ============================================================
describe("AUDIT-003: Proxy URL validation", () => {
  beforeEach(() => {
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.ALL_PROXY;
    delete process.env.NINE_ROUTER_PROXY_MANAGED;
    delete process.env.NINE_ROUTER_PROXY_URL;
    delete process.env.NINE_ROUTER_NO_PROXY;
    delete process.env.NO_PROXY;
  });

  it("source should contain validateProxyUrl function", () => {
    const source = fs.readFileSync(
      path.resolve(REPO_ROOT, "src/lib/network/outboundProxy.js"),
      "utf-8"
    );
    expect(source).toContain("function validateProxyUrl");
    expect(source).toContain("ALLOWED_PROXY_SCHEMES");
  });

  it("should accept valid http proxy URLs", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "http://proxy.example.com:8080",
    });
    // new URL().href normalizes (adds trailing slash)
    expect(process.env.HTTP_PROXY).toContain("http://proxy.example.com:8080");
    expect(process.env.HTTPS_PROXY).toContain("http://proxy.example.com:8080");
  });

  it("should accept valid https proxy URLs", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "https://proxy.example.com:443",
    });
    // new URL().href normalizes (drops default port 443, adds trailing slash)
    expect(process.env.HTTP_PROXY).toContain("https://proxy.example.com");
  });

  it("should accept valid socks5 proxy URLs", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "socks5://proxy.example.com:1080",
    });
    expect(process.env.ALL_PROXY).toBe("socks5://proxy.example.com:1080");
  });

  it("should reject URLs with shell metacharacters (newline)", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "http://proxy.example.com:8080\nmalicious",
    });
    expect(process.env.HTTP_PROXY).toBeUndefined();
  });

  it("should reject URLs with shell metacharacters (backtick)", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "http://`whoami`.example.com:8080",
    });
    expect(process.env.HTTP_PROXY).toBeUndefined();
  });

  it("should reject URLs with shell metacharacters (dollar)", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "http://$(whoami).example.com:8080",
    });
    expect(process.env.HTTP_PROXY).toBeUndefined();
  });

  it("should reject non-allowed schemes (file://)", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "file:///etc/passwd",
    });
    expect(process.env.HTTP_PROXY).toBeUndefined();
  });

  it("should reject non-allowed schemes (javascript:)", async () => {
    vi.resetModules();
    const { applyOutboundProxyEnv } = await import("../../src/lib/network/outboundProxy.js");
    applyOutboundProxyEnv({
      outboundProxyEnabled: true,
      outboundProxyUrl: "javascript:alert(1)",
    });
    expect(process.env.HTTP_PROXY).toBeUndefined();
  });
});

// ============================================================
// AUDIT-018 (#1972): Safe OAuth callback rendering and relaying
// ============================================================
describe("AUDIT-018: Safe OAuth callback", () => {
  const source = fs.readFileSync(
    path.resolve(REPO_ROOT, "src/app/callback/page.js"),
    "utf-8"
  );

  it("renders callback URL as React text rather than injecting HTML", () => {
    expect(source).toMatch(/<code\b[^>]*>\{typeof window[^}]*window\.location\.href[^}]*\}<\/code>/);
    expect(source).not.toContain("dangerouslySetInnerHTML");
    expect(source).not.toMatch(/\.innerHTML\s*=/);
    expect(source).not.toMatch(/document\.write\s*\(/);
  });

  it("does not render untrusted OAuth error fields as HTML", () => {
    expect(source).toContain('searchParams.get("error_description")');
    expect(source).not.toMatch(/<[^>]+>\s*\$\{(?:error|errorDescription|message)\}/);
    expect(source).not.toMatch(/\.insertAdjacentHTML\s*\(/);
  });

  it("relays callback secrets only to explicit opener origins", () => {
    expect(source).toContain("window.location.origin");
    expect(source).toContain("for (const origin of expectedOrigins)");
    expect(source).toContain('window.opener.postMessage({ type: "oauth_callback", data: callbackData }, origin)');
    expect(source).not.toMatch(/postMessage\([^;]*,\s*["']\*["']\s*\)/);
  });
});
