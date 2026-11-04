import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { ChunkRange } from './chunks';

/** One pass over the file, never holding more than one stream buffer: a 200 MB video stays out of the heap. */
export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Reads exactly one chunk by offset (a read stream doesn't promise chunk boundaries). */
export async function readChunk(file: string, range: ChunkRange): Promise<{ bytes: Buffer; sha256: string }> {
  const handle = await fsp.open(file, 'r');
  try {
    const bytes = Buffer.alloc(range.end - range.start);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, range.start + read);
      if (bytesRead === 0) throw new Error('file shrank while uploading');
      read += bytesRead;
    }
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await handle.close();
  }
}
