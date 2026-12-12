import { afterEach, expect, it, vi } from "vitest";
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/utils/debugLog.js", () => ({ dbg: vi.fn() }));

import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

const ok = () => Response.json({ mock: true });
const args = (id, compact = false) => ({
  model: "gpt-6-astra",
  body: { input: "prompt", ...(compact ? { _compact: true } : {}) },
  credentials: { connectionId: "same-account", rawHeaders: { "x-session-id": id } },
  stream: true,
});
const calls = () => proxyAwareFetch.mock.calls.map(([url, { headers }]) => [new URL(url).pathname, headers.session_id]);
const normal = "/backend-api/codex/responses";
const compact = `${normal}/compact`;
afterEach(() => vi.resetAllMocks());

it("chooses normal, compact, then normal on a single executor", async () => {
  proxyAwareFetch.mockImplementation(async () => ok());
  const executor = new CodexExecutor();
  for (const input of [args("one"), args("two", true), args("three")]) await executor.execute(input);
  expect(calls()).toEqual([[normal, "one"], [compact, "two"], [normal, "three"]]);
});

it.each(["HTTP", "SSE"])("keeps compact and session local across a concurrent %s retry", async (kind) => {
  let release;
  proxyAwareFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  proxyAwareFetch.mockImplementation(async () => ok());
  const executor = new CodexExecutor();
  executor.config = { ...executor.config, retry: { 503: { attempts: 1, delayMs: 0 } } };
  const input = args("client-a", true);
  const pending = executor.execute(input);
  await executor.execute(args("client-b"));
  release(kind === "HTTP" ? new Response(null, { status: 503 }) : new Response(
    'event: error\ndata: {"error":{"code":"server_is_overloaded"}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  expect((await pending).response.ok).toBe(true);
  expect(calls()).toEqual([[compact, "client-a"], [normal, "client-b"], [compact, "client-a"]]);
  const body = i => JSON.parse(proxyAwareFetch.mock.calls[i][1].body);
  expect(body(0)).toEqual(body(2));
  expect(body(0)).toHaveProperty("prompt_cache_key", "client-a");
  expect(body(0)).not.toHaveProperty("_compact");
  expect(body(0)).not.toHaveProperty("stream");
  expect(body(1)).toHaveProperty("stream", true);
  expect(input.body).toEqual({ input: "prompt", _compact: true });
});
