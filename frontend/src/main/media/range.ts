export type ByteRange = { start: number; end: number; partial: boolean };

/**
 * One `bytes=` range (what <video> sends when it seeks), clamped to the file. Multi-range and other
 * units are refused: a media element never needs them, and multipart replies are attack surface.
 * `end` is inclusive, as in Content-Range.
 */
export function parseRange(header: string | undefined | null, size: number): ByteRange | 'unsatisfiable' {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'unsatisfiable';
  let start: number;
  let end: number;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end, partial: true };
}
