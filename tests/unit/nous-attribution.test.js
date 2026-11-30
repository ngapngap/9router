import { beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

// Nous-specific attribution was retired. Keep the dynamic-compatible request,
// credential, header and proxy contracts independent of any built-in provider.
const provider = "openai-compatible-chat-fixture";
const model = "fixture-model";
const baseUrl = "https://gateway.example.test/v1";
const credentials = { apiKey: "private-test-key", providerSpecificData: { baseUrl, apiType: "chat" } };
const body = () => ({ model, messages: [{ role: "user", content: "hello" }] });

describe("dynamic-compatible request isolation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("does not invent host attribution or place credentials in the body", () => {
    const original = body();
    const transformed = new DefaultExecutor(provider).transformRequest(model, original, false, credentials);
    expect(transformed.tags).toBeUndefined();
    expect(JSON.stringify(transformed)).not.toContain(credentials.apiKey);
    expect(original.tags).toBeUndefined();
  });

  it("preserves caller tags and identities without conflicting defaults", () => {
    const tags = ["product=my-app", "client=my-client", "user=alice", "custom=value"];
    const transformed = new DefaultExecutor(provider).transformRequest(model, { ...body(), tags }, true, credentials);
    expect(transformed.tags).toEqual(tags);
    expect(tags).toEqual(["product=my-app", "client=my-client", "user=alice", "custom=value"]);
  });

  it.each(["user=alice", { user: "alice" }, 42])("preserves malformed caller tags for upstream validation: %j", (tags) => {
    const transformed = new DefaultExecutor(provider).transformRequest(model, { ...body(), tags }, false, credentials);
    expect(transformed.tags).toEqual(tags);
  });

  it("retains caller metadata through the JSON-schema fallback without credentials", () => {
    const transformed = new DefaultExecutor(provider).transformRequest(model, {
      ...body(), tags: ["custom=value"],
      response_format: { type: "json_schema", json_schema: { schema: { type: "object" } } },
    }, false, credentials);
    expect(transformed.tags).toEqual(["custom=value"]);
    expect(transformed.response_format).toEqual({ type: "json_object" });
    expect(JSON.stringify(transformed)).not.toContain(credentials.apiKey);
  });

  it("uses persisted endpoint configuration rather than body-supplied URLs", () => {
    const executor = new DefaultExecutor(provider);
    const untrustedBody = { ...body(), baseUrl: "https://attacker.example.test/v1", apiKey: "body-key" };
    expect(executor.buildUrl(model, false, 0, credentials)).toBe(`${baseUrl}/chat/completions`);
    expect(executor.buildHeaders(credentials, false, baseUrl, model, untrustedBody).Authorization).toBe(`Bearer ${credentials.apiKey}`);
  });

  it("does not let runtime header defaults replace the stored credential", () => {
    const headers = new DefaultExecutor(provider).buildHeaders({
      ...credentials,
      runtimeTransport: { headers: { Authorization: "Bearer untrusted-default", "X-Fixture": "kept" } },
    }, false, baseUrl, model);
    expect(headers.Authorization).toBe(`Bearer ${credentials.apiKey}`);
    expect(headers["X-Fixture"]).toBe("kept");
  });

  it("sends the configured body through the proxy with authentication confined to headers", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 }));
    const proxyOptions = { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.example.test:8080", strictProxy: true };
    const { response } = await new DefaultExecutor(provider).execute({
      model, body: { ...body(), tags: ["custom=value"] }, stream: false, credentials, proxyOptions,
    });
    expect(response.status).toBe(200);
    expect(proxyAwareFetch).toHaveBeenCalledWith(`${baseUrl}/chat/completions`, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${credentials.apiKey}` }),
    }), proxyOptions);
    const sent = JSON.parse(proxyAwareFetch.mock.calls[0][1].body);
    expect(sent.tags).toEqual(["custom=value"]);
    expect(JSON.stringify(sent)).not.toContain(credentials.apiKey);
    expect(proxyAwareFetch.mock.calls[0][0]).not.toContain(credentials.apiKey);
  });
});
