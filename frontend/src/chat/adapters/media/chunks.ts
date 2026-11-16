/** 512 KiB: small enough that a retry is cheap, large enough that per-request overhead is noise. */
export const CHUNK_SIZE = 512 * 1024;

export interface ChunkRange {
  index: number;
  start: number;
  /** Exclusive. */
  end: number;
}

export function planChunks(size: number, chunkSize = CHUNK_SIZE): ChunkRange[] {
  const out: ChunkRange[] = [];
  for (let start = 0, index = 0; start < size; start += chunkSize, index++) {
    out.push({ index, start, end: Math.min(size, start + chunkSize) });
  }
  return out;
}

/** One bit per chunk, base64: the server's "what do you already have" answer, and our checkpoint. */
export function encodeBitmap(have: ReadonlySet<number>, count: number): string {
  const bytes = new Uint8Array(Math.ceil(count / 8));
  for (const i of have) if (i >= 0 && i < count) bytes[i >> 3]! |= 1 << (i & 7);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Lenient like Node's own base64 decoder, which the server's answers were always read with: `-` and `_` count as `+` and `/`, other characters are skipped, padding is optional and ends the data. atob would throw on any of these. */
function fromBase64(text: string): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of text) {
    if (ch === '=') break;
    const v = B64.indexOf(ch === '-' ? '+' : ch === '_' ? '/' : ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
}

export function decodeBitmap(bitmap: string, count: number): Set<number> {
  const bytes = fromBase64(bitmap);
  const have = new Set<number>();
  for (let i = 0; i < count; i++) if (((bytes[i >> 3] ?? 0) >> (i & 7)) & 1) have.add(i);
  return have;
}

export function missingChunks(bitmap: string, count: number): number[] {
  const have = decodeBitmap(bitmap, count);
  return Array.from({ length: count }, (_, i) => i).filter((i) => !have.has(i));
}
