import { createHash } from 'node:crypto';

export const PATH = '/fixture/stream';
export const HOST = '127.0.0.1';
export const DEADLINE_MS = 5_000;
export const MAX_BODY = 4_096;
export const TOKEN_PREFIX = 'fixture-neutral-';
export const CASES = Object.freeze(Object.assign(Object.create(null), {
  fruits: Object.freeze([Object.freeze({ text: 'pear', units: 2 }), Object.freeze({ text: 'plum', units: 3 })]),
  glyphs: Object.freeze([Object.freeze({ text: '雪', units: 4 }), Object.freeze({ text: 'quote " and newline\n', units: 5 })]),
}));
// Independent literal expectations, not generated from the processing path.
export const GOLDEN = Object.freeze({ fruits: { parts: ['pear', 'plum'], units: 5 },
  glyphs: { parts: ['雪', 'quote " and newline\n'], units: 9 } });
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function* nodeTransform(id, items) {
  let units = 0;
  for (const item of items) {
    units += item.units;
    yield { id, kind: 'item', text: item.text };
  }
  yield { id, kind: 'usage', units };
}

export function verifyFrames(id, name, frames) {
  const { parts, units } = GOLDEN[name];
  if (frames.length !== parts.length + 1 || frames.some(({ id: observed }) => observed !== id)) {
    throw new Error('fixture frame count or correlation mismatch');
  }
  parts.forEach((text, i) => {
    if (frames[i].kind !== 'item' || frames[i].text !== text || Object.keys(frames[i]).length !== 3) {
      throw new Error('fixture item semantic mismatch');
    }
  });
  const usage = frames.at(-1);
  if (usage.kind !== 'usage' || usage.units !== units || Object.keys(usage).length !== 3) {
    throw new Error('fixture usage semantic mismatch');
  }
  return units;
}
