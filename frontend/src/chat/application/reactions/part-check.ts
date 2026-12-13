import { sha256Hex } from '@shared/sha256-hex';
import type { ReactPartName } from '@shared/domain/chat-domain';

export type PartVerdict = 'ok' | 'too_big' | 'sha256' | 'format';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const startsWith = (body: Uint8Array, magic: readonly number[], at = 0) => magic.every((b, i) => body[at + i] === b);
const isWebp = (body: Uint8Array) => startsWith(body, [0x52, 0x49, 0x46, 0x46]) && startsWith(body, [0x57, 0x45, 0x42, 0x50], 8);

function isLottie(body: Uint8Array): boolean {
  try {
    const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (typeof json !== 'object' || json === null || Array.isArray(json)) return false;
    const o = json as Record<string, unknown>;
    // bodymovin writes `v` (its version) as a string ("5.7.4"); fr / ip / op (frame rate, in and out points) are numbers.
    const version = typeof o.v === 'string' || typeof o.v === 'number';
    return version && (['fr', 'ip', 'op'] as const).every((k) => typeof o[k] === 'number');
  } catch {
    return false;
  }
}

/**
 * A downloaded part against the catalogue's `{ sha256, bytes }` (react asset sync): the size first (a longer body is not
 * hashed), then the hash, then the shape (idle: a PNG or a WebP; every other part: a Lottie). Pure: the caller logs the
 * reason (`react.part_rejected`).
 */
export function checkPart(part: ReactPartName, expected: { sha256: string; bytes: number }, body: Uint8Array): PartVerdict {
  if (body.byteLength > expected.bytes) return 'too_big';
  if (sha256Hex(body) !== expected.sha256) return 'sha256';
  const shaped = part === 'idle' ? startsWith(body, PNG) || isWebp(body) : isLottie(body);
  return shaped ? 'ok' : 'format';
}
