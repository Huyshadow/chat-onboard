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
  const bytes = Buffer.alloc(Math.ceil(count / 8));
  for (const i of have) if (i >= 0 && i < count) bytes[i >> 3]! |= 1 << (i & 7);
  return bytes.toString('base64');
}

export function decodeBitmap(bitmap: string, count: number): Set<number> {
  const bytes = Buffer.from(bitmap, 'base64');
  const have = new Set<number>();
  for (let i = 0; i < count; i++) if (((bytes[i >> 3] ?? 0) >> (i & 7)) & 1) have.add(i);
  return have;
}

export function missingChunks(bitmap: string, count: number): number[] {
  const have = decodeBitmap(bitmap, count);
  return Array.from({ length: count }, (_, i) => i).filter((i) => !have.has(i));
}
