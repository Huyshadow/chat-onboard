export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

// What may render inside the page. Everything else is "Save as…". Never image/svg+xml: an SVG is a
// document that can carry script. The type is decided by this list, not by what the server says.
const INLINE: Record<string, 'image' | 'video'> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'video/mp4': 'video',
  'video/webm': 'video',
};

// MIME for an upload, from the extension only: never sniffed from content, never taken from the OS.
// The server keeps what the first upload of a file said, and the inline decision is still inlineKind's.
const BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  zip: 'application/zip',
};

export function mimeForName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return 'application/octet-stream';
  const ext = name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(BY_EXTENSION, ext) ? BY_EXTENSION[ext]! : 'application/octet-stream';
}

export function attachmentKind(mime: string): 'image' | 'video' | 'file' {
  return inlineKind(mime) ?? 'file';
}

export function inlineKind(mime: string): 'image' | 'video' | null {
  const base = baseMime(mime);
  return Object.hasOwn(INLINE, base) ? INLINE[base]! : null;
}

/** The Content-Type media:// may serve for this mime: a key of our table, never the server's string. */
export function inlineMime(mime: string): string | null {
  const base = baseMime(mime);
  return Object.hasOwn(INLINE, base) ? base : null;
}

function baseMime(mime: string): string {
  return mime.split(';')[0]!.trim().toLowerCase();
}
