// react asset sync, Task 6: what a downloaded part must be before it is saved.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkPart } from '../../../src/chat/application/reactions/part-check';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const expected = (b: Uint8Array) => ({ sha256: sha(b), bytes: b.byteLength });
const text = (s: string) => new TextEncoder().encode(s);
const lottie = text(JSON.stringify({ v: '5.7.0', fr: 60, ip: 0, op: 90, layers: [] }));
// A WebP container header (RIFF, size, WEBP, a lossless chunk): the file must not come from the gitignored assets folder.
const webp = Uint8Array.from([...text('RIFF'), 0x1a, 0, 0, 0, ...text('WEBPVP8L'), 0x0d, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe('checkPart', () => {
  it('accepts a real WebP and a PNG for idle, and a Lottie for the other parts', () => {
    expect(checkPart('idle', expected(webp), webp)).toBe('ok');
    expect(checkPart('idle', expected(png), png)).toBe('ok');
    for (const part of ['hover', 'center', 'around', 'effect', 'activate'] as const) expect(checkPart(part, expected(lottie), lottie)).toBe('ok');
  });

  it('one byte over the listed size is too_big, whatever its hash', () => {
    const over = new Uint8Array([...lottie, 0x20]);
    expect(checkPart('hover', { sha256: sha(over), bytes: lottie.byteLength }, over)).toBe('too_big');
  });

  it('a flipped byte fails the hash', () => {
    const flipped = lottie.slice();
    flipped[3] = flipped[3]! ^ 1;
    expect(checkPart('hover', expected(lottie), flipped)).toBe('sha256');
  });

  it('a GIF for idle is the wrong format', () => {
    const gif = text('GIF89a-some-bytes');
    expect(checkPart('idle', expected(gif), gif)).toBe('format');
  });

  it('a Lottie needs numeric v, fr, ip and op', () => {
    for (const body of ['{"v":"5"}', '{"v":5,"fr":60,"ip":0}', 'not json', '[1,2]', 'null', '{"v":"5","fr":"60","ip":0,"op":9}', '{"fr":60,"ip":0,"op":9}']) {
      const bytes = text(body);
      expect(checkPart('center', expected(bytes), bytes)).toBe('format');
    }
  });

  it('a minimal Lottie with a string or numeric version is ok', () => {
    for (const body of ['{"v":"5","fr":60,"ip":0,"op":9}', '{"v":5,"fr":30,"ip":0,"op":1}']) {
      const bytes = text(body);
      expect(checkPart('center', expected(bytes), bytes)).toBe('ok');
    }
  });

  it('a Lottie is not accepted for idle, nor a PNG for another part', () => {
    expect(checkPart('idle', expected(lottie), lottie)).toBe('format');
    expect(checkPart('effect', expected(png), png)).toBe('format');
  });
});
