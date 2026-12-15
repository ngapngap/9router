import { encodePipeFrame } from './ipcV1.mjs';
import { PENDING_LEASE_MS, pipeAttempts } from './attempts.mjs';
import { allowDirectAutoClaw } from './egress.js';
import { estimateInputTokens } from 'open-sse/utils/usageTracking.js';
import { FETCH_CONNECT_TIMEOUT_MS, STREAM_FIRST_CHUNK_TIMEOUT_MS, STREAM_STALL_TIMEOUT_MS } from 'open-sse/config/runtimeConfig.js';
import { trackPendingRequest } from '@/lib/usageDb.js';
import { hasTrustedPipeHeaders } from '@/lib/auth/trustedPeer.js';

export function asPipeResponse(frame) {
  return new Response(frame, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(frame.length), 'X-9R-Action': 'pipe', 'Cache-Control': 'no-store' } });
}

export function pipeResolveAllowed(request) {
  // Resolve goes through the retained route + dashboardGuard once, with a
  // listener-stamped request marker, not a second HTTP dispatch to Next.
  return request.headers.get('x-9r-go-resolve') === '1' && hasTrustedPipeHeaders(request);
}

export function classifyPipeFailure(report) {
  const { errorClass, status, queued, upstreamCode } = report;
  if (errorClass === 'network') return { status: 502, message: 'AutoClaw upstream connection failed', terminal: true };
  if (upstreamCode === 410004 && (status === 401 || status === 403)) return { status: 403, message: 'AutoClaw account refused' };
  if (errorClass === 'quota_exhausted' || upstreamCode === 810000) return { status: 429, message: 'AutoClaw: Insufficient points (quota exhausted)' };
  if (errorClass === 'paywall_queue' || upstreamCode === 810001 || upstreamCode === 810003) {
    return { status: 429, message: queued ? 'AutoClaw: High demand; request queued' : 'AutoClaw: plan does not include this model' };
  }
  if (errorClass === 'auth_401' && (status === 401 || status === 403)) return { status, message: 'AutoClaw sign-in failed', refresh: true };
  if (errorClass === 'rate_limit' && status === 429) return { status, message: 'AutoClaw rate limit exceeded' };
  if (errorClass === 'upstream_5xx' && status >= 500 && status <= 599) return { status, message: 'AutoClaw upstream error' };
  return { status: 502, message: 'AutoClaw upstream failed', terminal: true };
}

export function tryPipeAttempt({ pipe, executor, execution, attemptId, connectionId, sourceFormat, targetFormat, stream, clientRequestedStreaming, requestStartTime, toolNameMap, customToolNames, model, provider, onRequestSuccess }) {
  if (!pipe || !executor.prepareAttempt || provider !== 'autoclaw' || !connectionId || !stream || !clientRequestedStreaming
    || targetFormat !== 'openai' || !['openai', 'openai-responses'].includes(sourceFormat)
    || toolNameMap?.size || (toolNameMap && Object.keys(toolNameMap).length)
    || customToolNames?.size || customToolNames?.length
    || execution.providerOverrides?.headers && Object.keys(execution.providerOverrides.headers).length
    || STREAM_FIRST_CHUNK_TIMEOUT_MS > 240_000 || STREAM_STALL_TIMEOUT_MS > 600_000) return null;
  const url = executor.buildUrl(model, true, 0, execution.credentials);
  if (!allowDirectAutoClaw(url, execution.proxyOptions)) return null;
  const responseHeaderMs = executor.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS;
  if (!Number.isSafeInteger(responseHeaderMs) || responseHeaderMs < 1 || responseHeaderMs > 120_000) return null;

  const chat = sourceFormat === 'openai';
  let frame;
  try {
    // AutoClaw's real executor transforms prompt and builds the account-bound
    // headers. Clone here so refusal to pipe leaves Node's inline body untouched.
    const { headers, transformedBody } = executor.prepareAttempt({ ...execution, body: structuredClone(execution.body) });
    // Surface the system prompt the pipe attempt sends so a 406 parseError
    // log shows what upstream actually refused (inline path sets this via
    // transformRequest; the pipe path builds the body here).
    try {
      const sysMsg = (transformedBody.messages || []).find((m) => m && m.role === 'system');
      executor.__lastSystem = sysMsg ? (typeof sysMsg.content === 'string' ? sysMsg.content : JSON.stringify(sysMsg.content)) : '';
    } catch { /* logging aid only */ }
    const payload = Buffer.from(JSON.stringify(transformedBody));
    frame = encodePipeFrame({
      v: 1, kind: 'pipeSpec', requestId: pipe.context.requestId, attemptId,
      upstream: { url, method: 'POST', headers: Object.fromEntries(new Headers(headers)) },
      bodyAction: 'replace', estimatedInputTokens: estimateInputTokens(execution.body),
      upstreamFormat: targetFormat, clientFormat: sourceFormat, streamMode: chat ? 'passthrough' : 'translate',
      timeouts: { dialMs: 10_000, responseHeaderMs, firstBodyChunkMs: STREAM_FIRST_CHUNK_TIMEOUT_MS, stallMs: STREAM_STALL_TIMEOUT_MS },
      normalization: { toolNameMap: {}, customToolNames: [], liftReasoningAliases: false, sanitizeClaudeReadArgs: false, stripLegacyProxyPrefix: false, usageWireBufferTokens: chat ? 2000 : 0, emitDoneSentinel: true },
      responsePolicy: { blockNonSseStatus200: true, forwardHeaders: ['retry-after', 'x-should-retry', 'anthropic-ratelimit-*'], abortTerminalFormat: chat ? 'chat_error' : 'responses_error', truncationCheck: true, deferredCompletionMs: chat ? 0 : 3000, headHoldMs: chat ? 0 : 2500 },
      peekPolicy: { mode: 'autoclaw_queue', maxBytes: 16_384, deadlineMs: 10_000 },
      usageMeta: { provider, model, connectionId, endpoint: pipe.endpoint, startedAtMs: requestStartTime, apiKeyId: pipe.apiKeyId },
    }, payload, false);
  } catch { return null; }

  const pending = (started, error = false) => trackPendingRequest(attemptId, model, provider, connectionId, started, error, PENDING_LEASE_MS);
  const attempt = { requestId: pipe.context.requestId, attemptId, connectionId, start: () => pending(true), end: (error) => pending(false, error), clear: onRequestSuccess, decide: pipe.decide };
  if (!pipeAttempts.publish(pipe.context, attempt, frame.length + pipe.originalBytes)) return null;
  return { success: true, response: asPipeResponse(frame), pipeFrame: frame };
}
