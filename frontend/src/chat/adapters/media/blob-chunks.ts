import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { ChunkRange } from './chunks';

/** One pass over the blob in slices, never holding more than one slice: a 200 MB video stays out of the heap. */
export async function hashBlob(blob: Blob, sliceBytes = 4 * 1024 * 1024): Promise<string> {
  const hash = sha256.create();
  for (let start = 0; start < blob.size; start += sliceBytes) {
    hash.update(new Uint8Array(await blob.slice(start, start + sliceBytes).arrayBuffer()));
  }
  return bytesToHex(hash.digest());
}

/** Reads exactly one chunk by offset. Web Crypto hashes the chunk: it is small and the digest is native. */
export async function readBlobChunk(blob: Blob, range: ChunkRange): Promise<{ bytes: Uint8Array; sha256: string }> {
  const bytes = new Uint8Array(await blob.slice(range.start, range.end).arrayBuffer());
  if (bytes.length !== range.end - range.start) throw new Error('file shrank while uploading');
  return { bytes, sha256: bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))) };
}
