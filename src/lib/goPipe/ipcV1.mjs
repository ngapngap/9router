import { Buffer } from 'node:buffer';
import { TextDecoder } from 'node:util';

export const ENDPOINTS = Object.freeze({
  resolve: '/internal/resolve', attemptError: '/internal/attempt-error',
  commit: '/internal/commit', peek: '/internal/peek', usage: '/internal/usage',
});
export const MAX_META_BYTES = 64 * 1024;
export const MAX_FRAME_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_CONTROL_BYTES = 16 * 1024;
export const MAX_USAGE_BATCH_BYTES = 512 * 1024;
export const MAX_USAGE_BATCH_EVENTS = 64;
export const MAX_USAGE_LINE_BYTES = 8 * 1024;
export const MAX_TARGET_PATH_BYTES = 4096;
export const MAX_TARGET_QUERY_BYTES = 8192;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$(?![\s\S])/;
const ID = /^[A-Za-z0-9._:/-]+$/;
const FORMATS = ['openai', 'openai-responses', 'openai-response', 'claude', 'gemini', 'gemini-cli', 'vertex', 'codex', 'antigravity', 'kiro', 'cursor', 'ollama', 'commandcode'];
const RESPONSE_HEADERS = ['retry-after', 'x-should-retry', 'anthropic-ratelimit-*'];
const BLOCKED_HEADERS = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'http2-settings', 'host', 'content-length', 'forwarded', 'x-real-ip']);

export class PipeContractError extends Error {
  constructor(code) { super(code); this.name = 'PipeContractError'; this.code = code; }
}
const fail = (code = 'invalid_ipc_message') => { throw new PipeContractError(code); };
const requireThat = (ok) => { if (!ok) fail(); };
const validString = (value) => typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value);
const text = (value, max, min = 1) => validString(value) && !/[\x00-\x1f\x7f]/.test(value) && Buffer.byteLength(value) >= min && Buffer.byteLength(value) <= max;
const integer = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const bool = (value) => typeof value === 'boolean';
const id = (value, max = 128) => text(value, max) && ID.test(value);
const plain = (value) => value !== null && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const oneOf = (choices, value) => choices.includes(value);
const list = (value, max, predicate) => Array.isArray(value) && value.length <= max && Object.keys(value).length === value.length && Array.from(value).every(predicate) && new Set(value).size === value.length;

function object(value, required, optional = {}) {
  requireThat(plain(value));
  const requiredKeys = Object.keys(required);
  const own = Object.keys(value);
  requireThat(requiredKeys.every((key) => Object.hasOwn(value, key)) && own.every((key) => Object.hasOwn(required, key) || Object.hasOwn(optional, key)));
  for (const key of own) requireThat((Object.hasOwn(required, key) ? required[key] : optional[key])(value[key]));
  return value;
}

function originPart(raw, isPath, max) {
  if (typeof raw !== 'string' || raw.length > max || /[\x00-\x20\x7f-\uffff]/.test(raw) || !(isPath ? /^[A-Za-z0-9._~!$&'()*+,;=:@/%-]+$/ : /^[A-Za-z0-9._~!$&'()*+,;=:@/?%-]*$/).test(raw) || /%(?![\dA-Fa-f]{2})/.test(raw)) return false;
  if (!isPath) return true;
  if (!raw.startsWith('/') || raw.startsWith('//') || /%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw)) return false;
  return !raw.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment));
}

function readHeader(headers, name) {
  if (!headers) fail('invalid_ipc_target');
  const keys = Object.keys(headers).filter((key) => key.toLowerCase() === name);
  if (keys.length !== 1) return null;
  const value = headers[keys[0]];
  return Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value;
}

export function parseResolveHeaders(headers) {
  const method = readHeader(headers, 'x-9r-orig-method');
  const path = readHeader(headers, 'x-9r-orig-path');
  const query = readHeader(headers, 'x-9r-orig-query');
  const retained = readHeader(headers, 'x-9r-body-retained');
  // This RPC is only for original POST requests. Other methods relay unchanged.
  if (method !== 'POST' || !originPart(path, true, MAX_TARGET_PATH_BYTES) || !originPart(query, false, MAX_TARGET_QUERY_BYTES) || !oneOf(['0', '1'], retained)) fail('invalid_ipc_target');
  return { method, path, query, bodyRetained: retained === '1' };
}

function upstreamHeaders(value) {
  if (!plain(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 48 && entries.every(([key, val]) => key.length <= 64 && HEADER_NAME.test(key) && !BLOCKED_HEADERS.has(key) && !key.startsWith('x-9r-') && !key.startsWith('x-forwarded-') && typeof val === 'string' && /^[\x20-\x7e]*$/.test(val) && val.length <= 8192);
}

// Structural URL validation is not the direct transport's origin/DNS/IP authorization.
function upstreamURL(value) {
  if (!text(value, 4096)) return false;
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?([/?][^#\\\s]*)?$/.exec(value);
  if (!match || !/[A-Za-z0-9]/.test(match[1]) || (match[2] !== undefined && Number(match[2]) > 65535)) return false;
  if (!match[3]) return true;
  const marker = match[3].indexOf('?');
  const path = marker === -1 ? match[3] : match[3].slice(0, marker);
  return (!path || originPart(path, true, 4096)) && (marker === -1 || originPart(match[3].slice(marker + 1), false, 4096));
}

function usageMeta(value) {
  return object(value, {
    provider: (x) => id(x, 64), model: (x) => text(x, 256), connectionId: id,
    apiKeyId: (x) => x === null || id(x), endpoint: (x) => originPart(x, true, MAX_TARGET_PATH_BYTES),
    startedAtMs: (x) => integer(x, 1),
  });
}
function upstream(value) {
  return object(value, { url: upstreamURL, method: (x) => x === 'POST', headers: upstreamHeaders });
}
function timeouts(value) {
  return object(value, {
    dialMs: (x) => integer(x, 1, 30000), responseHeaderMs: (x) => integer(x, 1, 120000),
    firstBodyChunkMs: (x) => integer(x, 1, 240000), stallMs: (x) => integer(x, 1, 600000),
  });
}
function normalization(value) {
  return object(value, {
    toolNameMap: (x) => plain(x) && Object.keys(x).length <= 256 && Object.entries(x).every(([key, val]) => text(key, 128) && text(val, 128) && !['__proto__', 'prototype', 'constructor'].includes(key)),
    customToolNames: (x) => list(x, 256, (item) => text(item, 128)),
    liftReasoningAliases: bool, sanitizeClaudeReadArgs: bool, stripLegacyProxyPrefix: bool,
    usageWireBufferTokens: (x) => integer(x, 0, 2000), emitDoneSentinel: bool,
  });
}
function responsePolicy(value) {
  return object(value, {
    blockNonSseStatus200: bool, forwardHeaders: (x) => list(x, RESPONSE_HEADERS.length, (item) => oneOf(RESPONSE_HEADERS, item)),
    abortTerminalFormat: (x) => oneOf(['none', 'chat_error', 'responses_error', 'responses_failed'], x), truncationCheck: bool,
    deferredCompletionMs: (x) => integer(x, 0, 3000), headHoldMs: (x) => integer(x, 0, 2500),
  });
}
function peekPolicy(value) {
  object(value, {
    mode: (x) => oneOf(['none', 'autoclaw_queue'], x), maxBytes: (x) => integer(x, 0, 16384), deadlineMs: (x) => integer(x, 0, 10000),
  });
  return value.mode === 'none' ? value.maxBytes === 0 && value.deadlineMs === 0 : value.maxBytes > 0 && value.deadlineMs > 0;
}
const version = (x) => x === 1;

export function validatePipeSpec(value) {
  return object(value, {
    v: version, kind: (x) => x === 'pipeSpec', requestId: id, attemptId: id, upstream,
    bodyAction: (x) => oneOf(['replace', 'keep_client_body'], x), estimatedInputTokens: (x) => integer(x, 0),
    upstreamFormat: (x) => oneOf(FORMATS, x), clientFormat: (x) => oneOf(FORMATS, x),
    streamMode: (x) => oneOf(['translate', 'passthrough', 'responses_relay'], x),
    timeouts, normalization, responsePolicy, peekPolicy, usageMeta,
  });
}

const ERRORS = ['auth_401', 'paywall_queue', 'quota_exhausted', 'rate_limit', 'upstream_5xx', 'network'];
export function validateAttemptError(value) {
  object(value, {
    v: version, kind: (x) => x === 'attemptError', requestId: id, attemptId: id, connectionId: id,
    seq: (x) => integer(x, 1, 65535), status: (x) => x === null || integer(x, 100, 599),
    errorClass: (x) => oneOf(ERRORS, x), queued: bool,
  }, { upstreamCode: (x) => integer(x, 0), messageSnippet: (x) => text(x, 256) });
  requireThat((value.status === null) === (value.errorClass === 'network') && (!value.queued || value.errorClass === 'paywall_queue'));
  return value;
}

export function validateCommit(value) {
  return object(value, {
    v: version, kind: (x) => x === 'commit', requestId: id, attemptId: id, connectionId: id,
    outcome: (x) => oneOf(['committed', 'cancelled', 'terminal'], x),
  });
}

const tokenFact = (x) => x === null || integer(x, 0);
const tokenFacts = (x) => object(x, { input: tokenFact, output: tokenFact, cachedInput: tokenFact, cacheCreation: tokenFact, reasoningOutput: tokenFact });
export function validateUsage(value) {
  object(value, {
    v: version, kind: (x) => x === 'pipeUsage', eventId: (x) => id(x, 384), requestId: id, attemptId: id,
    outcome: (x) => oneOf(['completed', 'failed', 'cancelled'], x),
    usageSource: (x) => oneOf(['reported', 'estimated', 'missing'], x), committed: (x) => x === true,
    truncated: bool, tokens: tokenFacts, usageMeta,
  });
  requireThat((value.usageSource === 'missing') === Object.values(value.tokens).every((fact) => fact === null));
  return value;
}

export function validateUsageAck(value) {
  return object(value, { v: version, kind: (x) => x === 'usageAck', eventId: (x) => id(x, 384) });
}

// JSON.parse owns grammar; this bounded token walk rejects duplicate decoded keys,
// surrogate replacement and non-integer wire numbers before shape validation.
function parseStrictJSON(bytes, validate) {
  try {
    const raw = utf8.decode(bytes);
    const result = JSON.parse(raw);
    const lex = /[\t\n\r ]*("(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:])/gy;
    const token = () => lex.exec(raw)?.[1];
    function walk(t, depth) {
      requireThat(depth <= 32 && t !== undefined);
      if (t === '{') {
        const keys = new Set();
        let key = token();
        while (key !== '}') {
          const decoded = JSON.parse(key);
          requireThat(validString(decoded) && !keys.has(decoded));
          keys.add(decoded);
          requireThat(token() === ':');
          walk(token(), depth + 1);
          if (token() === '}') return;
          key = token();
        }
      } else if (t === '[') {
        let item = token();
        while (item !== ']') {
          walk(item, depth + 1);
          if (token() === ']') return;
          item = token();
        }
      } else if (t.startsWith('"')) {
        requireThat(validString(JSON.parse(t)));
      } else if (/^-?\d/.test(t)) {
        requireThat(/^-?\d+$/.test(t) && Number.isSafeInteger(Number(t)));
      }
    }
    walk(token(), 0);
    return validate(result);
  } catch (error) {
    if (error instanceof PipeContractError) throw error;
    fail('invalid_ipc_json');
  }
}

const buffer = (value) => {
  if (!(value instanceof Uint8Array)) fail('invalid_ipc_bytes');
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
};

async function readBytes(readable, max) {
  const stream = readable?.body !== undefined ? readable.body : readable;
  const chunks = [];
  let size = 0;
  if (stream === null || !stream?.[Symbol.asyncIterator]) fail('invalid_ipc_bytes');
  try {
    for await (const chunk of stream) {
      const bytes = buffer(chunk);
      size += bytes.length;
      if (size > max) fail('oversize_ipc_message');
      chunks.push(bytes);
    }
  } catch (error) {
    if (error instanceof PipeContractError) throw error;
    fail('partial_ipc_message');
  }
  return Buffer.concat(chunks, size);
}

export async function readControlJSON(readable, validate) {
  return parseStrictJSON(await readBytes(readable, MAX_CONTROL_BYTES), validate);
}

function bodyOK(spec, bytes, bodyRetained) {
  if (bytes.length > MAX_FRAME_BODY_BYTES) fail('oversize_ipc_body');
  if (spec.bodyAction === 'keep_client_body' && (bodyRetained !== true || bytes.length !== 0)) fail('invalid_ipc_body_retention');
}
export function encodePipeFrame(spec, body, bodyRetained) {
  validatePipeSpec(spec);
  const bytes = buffer(body);
  bodyOK(spec, bytes, bodyRetained);
  const meta = Buffer.from(JSON.stringify(spec));
  if (meta.length < 1 || meta.length > MAX_META_BYTES) fail('oversize_ipc_metadata');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(meta.length);
  return Buffer.concat([prefix, meta, bytes]);
}
export function decodePipeFrame(frame, bodyRetained) {
  const bytes = buffer(frame);
  if (bytes.length < 4) fail('partial_ipc_frame');
  const length = bytes.readUInt32BE(0);
  if (length === 0 || length > MAX_META_BYTES) fail('invalid_ipc_metadata_length');
  if (bytes.length < 4 + length) fail('partial_ipc_frame');
  const spec = parseStrictJSON(bytes.subarray(4, 4 + length), validatePipeSpec);
  const body = bytes.subarray(4 + length);
  bodyOK(spec, body, bodyRetained);
  return { spec, body };
}

function decodeNDJSON(input, validate) {
  const bytes = buffer(input);
  if (bytes.length > MAX_USAGE_BATCH_BYTES) fail('oversize_ipc_message');
  if (!bytes.length || bytes.at(-1) !== 10) fail('partial_ipc_ndjson');
  const out = [];
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    if (end <= start || end - start > MAX_USAGE_LINE_BYTES || out.length >= MAX_USAGE_BATCH_EVENTS || bytes.subarray(start, end).includes(13)) fail('invalid_ipc_ndjson');
    out.push(parseStrictJSON(bytes.subarray(start, end), validate));
    start = end + 1;
  }
  return out;
}

export function decodeUsageBatch(bytes) { return decodeNDJSON(bytes, validateUsage); }
export function decodeUsageAcks(bytes) { return decodeNDJSON(bytes, validateUsageAck); }
export async function readUsageBatch(readable) { return decodeUsageBatch(await readBytes(readable, MAX_USAGE_BATCH_BYTES)); }
function encodeNDJSON(values, validate) {
  if (!Array.isArray(values) || !values.length || values.length > MAX_USAGE_BATCH_EVENTS) fail('invalid_ipc_ndjson');
  const lines = [];
  let size = 0;
  for (const value of values) {
    validate(value);
    const line = Buffer.from(`${JSON.stringify(value)}\n`);
    size += line.length;
    if (size > MAX_USAGE_BATCH_BYTES || line.length - 1 > MAX_USAGE_LINE_BYTES) fail('oversize_ipc_message');
    lines.push(line);
  }
  return Buffer.concat(lines, size);
}
export function encodeUsageBatch(values) { return encodeNDJSON(values, validateUsage); }
export function encodeUsageAcks(values) { return encodeNDJSON(values, validateUsageAck); }
