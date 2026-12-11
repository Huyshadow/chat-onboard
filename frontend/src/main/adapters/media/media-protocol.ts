import type { CustomScheme, Protocol } from 'electron';
import { MediaError } from '@chat/adapters/media/media-api';
import { inlineMime } from '@shared/media';
import type { Logger } from '@platform/logger';
import type { FetchRange, MediaCache } from './media-cache';
import { parseRange } from './range';
import { UUID_PATTERN } from '@shared/limits';
import { REACT_PART_SHA256 } from '@shared/react-part-path';

export const MEDIA_SCHEME = 'media';
const MEDIA_HOST = 'm';
/** media://r/<sha256>: a react part saved on this device (react asset sync). */
const REACT_PART_HOST = 'r';

// stream: a <video> reads a Range response as it arrives. No bypassCSP and no corsEnabled: the page may
// show these bytes, never read them from script.
export const MEDIA_SCHEME_PRIVILEGES: CustomScheme = {
  scheme: MEDIA_SCHEME,
  privileges: { standard: true, secure: true, stream: true },
};

const MEDIA_ID = UUID_PATTERN;

/** media://m/<mediaId> → the id, or null for anything else (other hosts, extra segments, queries, odd ids). */
export function mediaIdFromUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${MEDIA_SCHEME}:` || url.host !== MEDIA_HOST || url.search || url.hash || url.username || url.password) return null;
  const id = url.pathname.slice(1);
  return MEDIA_ID.test(id) ? id : null;
}

/** media://r/<sha256> → the sha256, or null for anything else (other hosts, case, `..`, extra segments, queries). */
export function reactPartShaFromUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${MEDIA_SCHEME}:` || url.host !== REACT_PART_HOST || url.search || url.hash || url.username || url.password) return null;
  const sha = url.pathname.slice(1);
  return REACT_PART_SHA256.test(sha) ? sha : null;
}

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47];
const startsWith = (b: Uint8Array, magic: readonly number[], at = 0) => magic.every((m, i) => b[at + i] === m);
/** A part is a PNG, a WebP (idle) or a Lottie (never drawn from a URL); anything else is served as opaque bytes. */
function partMime(b: Uint8Array): string {
  if (startsWith(b, PNG_HEAD)) return 'image/png';
  if (startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return 'application/octet-stream';
}

export interface ResolvedMedia {
  /** The cache of the identity this answer belongs to, chosen with it, never looked up separately. */
  cache: MediaCache;
  name: string;
  size: number;
  mime: string;
  sha256: string;
  fetchRange: FetchRange;
}

export interface MediaProtocolDeps {
  protocol: Pick<Protocol, 'handle'>;
  /** null: no stored message of the current identity points at this id (or chat is off). */
  resolve(mediaId: string): Promise<ResolvedMedia | null>;
  resolveReactStill?(mediaId: string): Promise<Uint8Array<ArrayBuffer> | null>;
  /** The saved bytes of a react part by its (already validated) sha256, or null when this device has none. */
  resolveReactPart?(sha256: string): Promise<Uint8Array<ArrayBuffer> | null>;
  log: Logger;
}

export function registerMediaProtocol(deps: MediaProtocolDeps): void {
  deps.protocol.handle(MEDIA_SCHEME, (request) => serveMedia(deps, request));
}

export async function serveMedia(deps: Omit<MediaProtocolDeps, 'protocol'>, request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return status(405);
  if (new URL(request.url).host === REACT_PART_HOST) return serveReactPart(deps, request);
  const mediaId = mediaIdFromUrl(request.url);
  if (!mediaId) {
    deps.log.warn('media.protocol_rejected');
    return status(404);
  }
  const media = await deps.resolve(mediaId).catch(() => null);
  if (!media) {
    const still = await deps.resolveReactStill?.(mediaId).catch(() => null);
    if (!still) return status(404);
    return new Response(request.method === 'HEAD' ? null : still, {
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(still.byteLength),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  // Only what our allowlist names renders here, under the type our table gives it. A PDF, an HTML file or
  // an SVG is "Save as…", whatever the server or the sender called it.
  const contentType = inlineMime(media.mime);
  if (!contentType) return status(404);

  const range = parseRange(request.headers.get('range'), media.size);
  const headers = new Headers({
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${media.size}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Length', String(range.end - range.start + 1));
  if (range.partial) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${media.size}`);
  const code = range.partial ? 206 : 200;
  if (request.method === 'HEAD') return new Response(null, { status: code, headers });

  try {
    const body = await media.cache.stream({ sha256: media.sha256, size: media.size }, range.start, range.end, media.fetchRange);
    return new Response(body, { status: code, headers });
  } catch (err) {
    // The server no longer lets this identity read it (the message's conversation was left, say).
    if (err instanceof MediaError && err.kind === 'not_found') return status(404);
    deps.log.warn('media.fetch_failed', { err });
    return status(502);
  }
}

async function serveReactPart(deps: Omit<MediaProtocolDeps, 'protocol'>, request: Request): Promise<Response> {
  const sha = reactPartShaFromUrl(request.url);
  if (!sha) {
    deps.log.warn('media.protocol_rejected');
    return status(404);
  }
  const bytes = await deps.resolveReactPart?.(sha).catch(() => null);
  if (!bytes) return status(404);
  return new Response(request.method === 'HEAD' ? null : bytes, {
    headers: {
      'Content-Type': partMime(bytes),
      'Content-Length': String(bytes.byteLength),
      // The name is the content's hash, so the answer for this URL never changes.
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function status(code: number): Response {
  return new Response(null, { status: code, headers: { 'X-Content-Type-Options': 'nosniff' } });
}
