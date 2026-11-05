import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class CryptoError extends Error {
  override name = 'CryptoError';
}

function requireKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) throw new CryptoError(`key must be ${KEY_BYTES} bytes`);
}

export function seal(key: Buffer, plaintext: string, aad: string): Buffer {
  requireKey(key);
  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  } catch {
    throw new CryptoError('seal failed');
  }
}

export function open(key: Buffer, sealed: Uint8Array, aad: string): string {
  requireKey(key);
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new CryptoError('sealed value is too short');
  try {
    const buf = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
    const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    throw new CryptoError('open failed');
  }
}
