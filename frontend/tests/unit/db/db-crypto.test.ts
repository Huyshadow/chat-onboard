import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CryptoError, KEY_BYTES, open, seal } from '../../../src/db/adapters/crypto/crypto';

describe('db crypto', () => {
  const key = randomBytes(KEY_BYTES);

  it('round-trips text under its aad and never repeats an iv', () => {
    const a = seal(key, 'hi', 'c1:1');
    const b = seal(key, 'hi', 'c1:1');
    expect(open(key, a, 'c1:1')).toBe('hi');
    expect(open(key, b, 'c1:1')).toBe('hi');
    expect(a.subarray(0, 12).equals(b.subarray(0, 12))).toBe(false);
    expect(open(key, seal(key, '', 'x'), 'x')).toBe('');
    expect(open(key, seal(key, 'héllo 🌍', 'x'), 'x')).toBe('héllo 🌍');
  });

  it('refuses the wrong key, the wrong aad, a flipped ciphertext byte and a flipped tag byte with CryptoError', () => {
    const sealed = seal(key, 'secret body', 'c1:1');
    const flip = (i: number) => {
      const copy = Buffer.from(sealed);
      copy[i] = copy[i]! ^ 0xff;
      return copy;
    };
    expect(() => open(randomBytes(KEY_BYTES), sealed, 'c1:1')).toThrow(CryptoError);
    expect(() => open(key, sealed, 'c1:2')).toThrow(CryptoError);
    expect(() => open(key, flip(sealed.length - 1), 'c1:1')).toThrow(CryptoError);
    expect(() => open(key, flip(12), 'c1:1')).toThrow(CryptoError);
    expect(() => open(key, flip(0), 'c1:1')).toThrow(CryptoError);
    try {
      open(key, sealed, 'c1:2');
    } catch (e) {
      expect((e as Error).message).not.toContain('secret body');
    }
  });

  it('refuses a sealed buffer shorter than iv+tag', () => {
    expect(() => open(key, new Uint8Array(27), 'a')).toThrow(CryptoError);
    expect(() => open(key, new Uint8Array(0), 'a')).toThrow(CryptoError);
  });

  it('a 32-byte key is required', () => {
    expect(() => seal(Buffer.alloc(16), 'x', 'a')).toThrow(CryptoError);
    expect(() => open(Buffer.alloc(16), new Uint8Array(40), 'a')).toThrow(CryptoError);
  });
});
