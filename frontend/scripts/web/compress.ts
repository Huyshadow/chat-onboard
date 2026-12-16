import type http from 'node:http';
import type { Transform } from 'node:stream';
import { constants, createBrotliCompress, createGzip } from 'node:zlib';

// The text bodies worth it: a react part is a Lottie JSON or an SVG (often 100–400 KB that shrink 5–13×), which over a
// tunnel is most of a long press's wait. Images and video are already compressed and pass as they are.
const TEXT = new Set(['application/json', 'image/svg+xml']);

/** A brotli or gzip stream for this response when the client takes one; null leaves the body as it is (a range, an encoded
 * or non-text body, an error). Quality 5 keeps brotli cheap enough to run per request. */
export function compressorFor(req: http.IncomingMessage, status: number, type: string | null | undefined, encoding: string | null | undefined): { encoding: 'br' | 'gzip'; stream: Transform } | null {
  if (status !== 200 || encoding || req.headers.range || !TEXT.has((type ?? '').split(';')[0]!.trim().toLowerCase())) return null;
  const accepted = String(req.headers['accept-encoding'] ?? '');
  if (/\bbr\b/.test(accepted)) return { encoding: 'br', stream: createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }) };
  if (/\bgzip\b/.test(accepted)) return { encoding: 'gzip', stream: createGzip() };
  return null;
}
