import { describe, expect, it, vi } from 'vitest';
import { createPipeAttempts, RETRY_WINDOW_MS } from '../../src/lib/goPipe/attempts.mjs';
import { classifyPipeFailure, tryPipeAttempt } from '../../src/lib/goPipe/policy.js';
import { resolveCanaryCredentials, allowDirectAutoClaw } from '../../src/lib/goPipe/egress.js';
import { resolveConnectionProxyConfig } from '../../src/lib/network/connectionProxy.js';

vi.mock('../../src/lib/network/connectionProxy.js', () => ({ resolveConnectionProxyConfig: vi.fn() }));
vi.mock('@/lib/usageDb.js', () => ({ trackPendingRequest: vi.fn() }));

const attempt = (context, attemptId, connectionId, decide = vi.fn()) => ({
  requestId: context.requestId, attemptId, connectionId, decide,
  start: vi.fn(), end: vi.fn(), clear: vi.fn(),
});
const report = (a, seq = 1) => ({ requestId: a.requestId, attemptId: a.attemptId, connectionId: a.connectionId, seq, status: 401, queued: false, errorClass: 'auth_401' });
const disposition = (a, outcome = 'committed') => ({ requestId: a.requestId, attemptId: a.attemptId, connectionId: a.connectionId, outcome });

describe('go pipe Node attempt policy', () => {
  it('binds account, attempt and sequence before any decision; exact replay does not repeat work', async () => {
    const registry = createPipeAttempts();
    const ctx = registry.open();
    const b = attempt(ctx, 'a2', 'account-b');
    const frame = Buffer.from('replacement');
    const a = attempt(ctx, 'a1', 'account-a', vi.fn(async () => {
      expect(registry.publish(ctx, b, 1024)).toBe(true);
      return { frame };
    }));
    expect(registry.publish(ctx, a, 1024)).toBe(true);
    expect(await registry.fail({ ...report(a), connectionId: 'wrong' })).toEqual({ status: 409 });
    expect(await registry.fail(report(a, 2))).toEqual({ status: 409 });
    expect(a.decide).not.toHaveBeenCalled();
    expect(await registry.fail(report(a))).toEqual({ frame });
    expect(await registry.fail(report(a))).toEqual({ frame });
    expect(await registry.fail({ ...report(a), status: 403 })).toEqual({ status: 409 });
    expect(a.decide).toHaveBeenCalledTimes(1);
    expect(a.end).toHaveBeenCalledWith(true);
    expect(b.start).toHaveBeenCalledTimes(1);
    expect(await registry.finish(disposition(a))).toBe(409);
    expect(await registry.finish(disposition(b))).toBe(204);
    expect(await registry.finish(disposition(b))).toBe(204);
    expect(await registry.fail(report(b, 2))).toEqual({ status: 409 });
    expect(b.clear).toHaveBeenCalledTimes(1);
    expect(b.end).not.toHaveBeenCalled(); // final usage owns committed pending end
  });

  it('isolates concurrent queue and auth reports and never clears on cancel', async () => {
    const registry = createPipeAttempts();
    const a = attempt(registry.open(), 'a1', 'account-a');
    const b = attempt(registry.open(), 'b1', 'account-b');
    const ca = { ...registry.open(), requestId: a.requestId };
    const cb = { ...registry.open(), requestId: b.requestId };
    a.decide.mockImplementation(async (r) => ({ final: true, ...classifyPipeFailure(r) }));
    b.decide.mockImplementation(async (r) => ({ final: true, ...classifyPipeFailure(r) }));
    registry.publish(ca, a, 1); registry.publish(cb, b, 1);
    const [queued, auth] = await Promise.all([
      registry.fail({ ...report(a), status: 429, errorClass: 'paywall_queue', queued: true, upstreamCode: 810003 }),
      registry.fail(report(b)),
    ]);
    expect(queued).toMatchObject({ status: 429 });
    expect(queued.refresh).toBeUndefined();
    expect(auth).toMatchObject({ status: 401, refresh: true });
    expect(classifyPipeFailure({ ...report(b), upstreamCode: 410004 }).refresh).toBeUndefined();
    expect(classifyPipeFailure({ ...report(b), upstreamCode: 810000 })).toMatchObject({ status: 429 });
    const cc = registry.open();
    const c = attempt(cc, 'c1', 'account-c');
    registry.publish(cc, c, 1);
    expect(await registry.finish(disposition(c, 'cancelled'))).toBe(204);
    expect(c.end).toHaveBeenCalledWith(false);
    expect(c.clear).not.toHaveBeenCalled();
  });

  it('enforces expiry, and passes abort to an in-flight decision', async () => {
    let clock = Date.now();
    const registry = createPipeAttempts({ now: () => clock });
    const ctx = registry.open();
    const a = attempt(ctx, 'a1', 'account-a');
    registry.publish(ctx, a, 1);
    clock += RETRY_WINDOW_MS;
    expect(await registry.fail(report(a))).toEqual({ status: 409 });
    expect(a.end).toHaveBeenCalledWith(false);
    const next = registry.open();
    const b = attempt(next, 'b1', 'account-b', vi.fn(async (_r, context) => {
      await new Promise((resolve) => context.controller.signal.addEventListener('abort', resolve, { once: true }));
      return { status: 499 };
    }));
    registry.publish(next, b, 1);
    const failure = registry.fail(report(b));
    expect(await registry.finish(disposition(b, 'cancelled'))).toBe(204);
    expect(await failure).toEqual({ status: 409 });
    expect(b.clear).not.toHaveBeenCalled();
  });

  it('does not prepare any bytes for unported formats and JSON output', () => {
    const prepareAttempt = vi.fn();
    const options = { pipe: {}, provider: 'autoclaw', connectionId: 'account-a', executor: { prepareAttempt }, targetFormat: 'openai', sourceFormat: 'openai', stream: true, clientRequestedStreaming: false };
    expect(tryPipeAttempt(options)).toBeNull();
    expect(tryPipeAttempt({ ...options, sourceFormat: 'claude', clientRequestedStreaming: true })).toBeNull();
    expect(prepareAttempt).not.toHaveBeenCalled();
  });

  it('honors live global proxy/noProxy and rejects missing or strict bypass pool', async () => {
    const host = 'https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw/v1/chat/completions';
    const names = ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','https_proxy','all_proxy','no_proxy','NINE_ROUTER_PROXY_MANAGED','NINE_ROUTER_PROXY_URL','NINE_ROUTER_NO_PROXY'];
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    for (const name of names) delete process.env[name];
    try {
      const creds = { providerSpecificData: { proxyPoolId: '__none__' } };
      resolveConnectionProxyConfig.mockResolvedValue({ source: 'none' });
      expect(allowDirectAutoClaw(host, (await resolveCanaryCredentials(creds, {}, host)).canaryProxyOptions)).toBe(true);
      const global = { outboundProxyEnabled: true, outboundProxyUrl: 'http://proxy.example:8080' };
      expect(allowDirectAutoClaw(host, (await resolveCanaryCredentials(creds, global, host)).canaryProxyOptions)).toBe(false);
      expect(allowDirectAutoClaw(host, (await resolveCanaryCredentials(creds, { ...global, outboundNoProxy: '.autoglm.ai' }, host)).canaryProxyOptions)).toBe(true);
      resolveConnectionProxyConfig.mockResolvedValue({ source: 'none', proxyPoolId: 'inactive', proxyPool: null });
      await expect(resolveCanaryCredentials(creds, {}, host)).rejects.toThrow('policy unavailable');
      resolveConnectionProxyConfig.mockResolvedValue({ source: 'pool', proxyPoolId: 'strict', proxyPool: {}, strictProxy: true, connectionProxyEnabled: true, connectionProxyUrl: 'http://proxy.example:8080', connectionNoProxy: '*' });
      await expect(resolveCanaryCredentials(creds, {}, host)).rejects.toThrow('policy unavailable');
      await expect(resolveCanaryCredentials(creds, { ...global, outboundProxyUrl: 'invalid' }, host)).rejects.toThrow('policy unavailable');
    } finally {
      for (const name of names) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      }
    }
  });
});
