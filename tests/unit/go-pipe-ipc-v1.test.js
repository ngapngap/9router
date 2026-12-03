import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  ENDPOINTS, MAX_FRAME_BODY_BYTES, MAX_META_BYTES, MAX_USAGE_BATCH_EVENTS,
  PipeContractError, decodePipeFrame, decodeUsageAcks, decodeUsageBatch, encodePipeFrame,
  encodeUsageAcks, encodeUsageBatch, parseResolveHeaders, readControlJSON, readUsageBatch,
  validateAttemptError, validateCommit, validatePipeSpec, validateUsage,
} from '../../src/lib/goPipe/ipcV1.mjs';

const fixture = JSON.parse(readFileSync(new URL('../../contracts/fixtures/go-pipe-v1.json', import.meta.url), 'utf8'));
const schema = JSON.parse(readFileSync(new URL('../../contracts/go-pipe-v1.schema.json', import.meta.url), 'utf8'));
const body = Buffer.from(fixture.replacementHex, 'hex');
function rawFrame(meta, raw = Buffer.alloc(0)) {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(meta.length);
  return Buffer.concat([prefix, meta, raw]);
}
const resolveHeaders = ({method, path, query, bodyRetained}) => ({
  'x-9r-orig-method': method, 'x-9r-orig-path': path, 'x-9r-orig-query': query, 'x-9r-body-retained': bodyRetained ? '1' : '0',
});

describe('Go pipe IPC v1 shared vectors', () => {
  it('documents five routes without enabling peek', () => {
    expect(Object.values(ENDPOINTS)).toEqual(Object.keys(schema['x-ipc'].routes));
    expect(schema.$defs.peekReserved).toBe(false);
  });

  for (const {target, valid} of fixture.targets) {
    it(`validates origin form ${JSON.stringify(target)}`, () => {
      if (valid) expect(parseResolveHeaders(resolveHeaders(target))).toEqual(target);
      else expect(() => parseResolveHeaders(resolveHeaders(target))).toThrow(PipeContractError);
    });
  }

  it('rejects missing or duplicate resolve fields', () => {
    const h = resolveHeaders(fixture.targets[0].target);
    expect(() => parseResolveHeaders({...h, 'X-9R-Orig-Query': 'ignored'})).toThrow(PipeContractError);
    expect(() => parseResolveHeaders({...h, 'x-9r-orig-query': ['a', 'b']})).toThrow(PipeContractError);
    delete h['x-9r-orig-query'];
    expect(() => parseResolveHeaders(h)).toThrow(PipeContractError);
  });

  for (const c of fixture.frameCases) {
    it(c.name, () => {
      const s = {...fixture.pipeSpec, bodyAction: c.bodyAction};
      const raw = c.body ? body : Buffer.alloc(0);
      const frame = rawFrame(Buffer.from(JSON.stringify(s)), raw);
      if (c.valid) {
        expect(encodePipeFrame(s, raw, c.retained)).toEqual(frame);
        expect(decodePipeFrame(frame, c.retained)).toEqual({spec: s, body: raw});
      } else {
        expect(() => encodePipeFrame(s, raw, c.retained)).toThrow(PipeContractError);
        expect(() => decodePipeFrame(frame, c.retained)).toThrow(PipeContractError);
      }
    });
  }

  it('rejects incomplete, invalid UTF-8 and oversized frames', () => {
    const frame = encodePipeFrame(fixture.pipeSpec, body, false);
    const overflow = Buffer.alloc(4);
    overflow.writeUInt32BE(MAX_META_BYTES + 1);
    for (const bad of [frame.subarray(0,3), frame.subarray(0,5), Buffer.alloc(4), overflow,
      rawFrame(Buffer.from([0xff])), rawFrame(Buffer.from(JSON.stringify(fixture.pipeSpec)), Buffer.alloc(MAX_FRAME_BODY_BYTES + 1)),
    ]) expect(() => decodePipeFrame(bad, false)).toThrow(PipeContractError);
  });

  it('rejects prohibited headers, closed enums, missing keys, and timer excess', () => {
    const original = fixture.pipeSpec;
    for (const bad of [
      {...original, unexpected: 1}, {...original, streamMode: 'guess'},
      {...original, peekPolicy: {mode: 'codex_200', maxBytes: 1, deadlineMs: 1}},
      {...original, timeouts: {...original.timeouts, firstBodyChunkMs: 240001}},
      {...original, upstream: {...original.upstream, headers: {'proxy-authorization': 'secret'}}},
      {...original, upstream: {...original.upstream, headers: {'X-9R-Secret': 'secret'}}},
      {...original, upstream: {...original.upstream, headers: {'content-type': 'application/json\n'}}},
      {...original, normalization: {...original.normalization, customToolNames: null}},
    ]) expect(() => validatePipeSpec(bad)).toThrow(PipeContractError);
  });

  it('reads fragmented attempt / commit controls with exact shape', async () => {
    for (const event of fixture.attemptErrors) {
      const wire = Buffer.from(JSON.stringify(event));
      expect(await readControlJSON(Readable.from([wire.subarray(0,6), wire.subarray(6)]), validateAttemptError)).toEqual(event);
    }
    expect(validateCommit(fixture.commit)).toEqual(fixture.commit);
    expect(() => validateCommit({...fixture.commit, outcome: 'clear_error'})).toThrow(PipeContractError);
    const snippet = {...fixture.attemptErrors[0], messageSnippet: '😀'.repeat(64)};
    expect(validateAttemptError(snippet)).toEqual(snippet);
    expect(() => validateAttemptError({...snippet, messageSnippet: `${snippet.messageSnippet}!`})).toThrow(PipeContractError);
    expect(() => validateAttemptError({...snippet, messageSnippet: '\ud800'})).toThrow(PipeContractError);
  });

  it('does not ACK incomplete, invalid or non-persistable usage', async () => {
    const wire = encodeUsageBatch([fixture.usage]);
    expect(decodeUsageBatch(wire)).toEqual([fixture.usage]);
    expect(await readUsageBatch(Readable.from([wire.subarray(0,1), wire.subarray(1)]))).toEqual([fixture.usage]);
    expect(() => validateUsage({...fixture.usage, committed: false})).toThrow(PipeContractError);
    expect(() => validateUsage({...fixture.usage, usageSource: 'missing'})).toThrow(PipeContractError);
    expect(() => validateUsage({...fixture.usage, usageMeta: {...fixture.usage.usageMeta, endpoint: '/v1/responses?secret=1'}})).toThrow(PipeContractError);
    expect(decodeUsageAcks(encodeUsageAcks([fixture.ack]))).toEqual([fixture.ack]);
    for (const bad of fixture.invalidAckLines) expect(() => decodeUsageAcks(Buffer.from(bad))).toThrow(PipeContractError);
    expect(() => decodeUsageAcks(Buffer.from(`${JSON.stringify(fixture.ack)}\n`.repeat(MAX_USAGE_BATCH_EVENTS + 1)))).toThrow(PipeContractError);
  });
});
