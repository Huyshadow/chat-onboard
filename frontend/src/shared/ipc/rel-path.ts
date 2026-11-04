import { z } from 'zod';

export const GUARD_ERROR_CODES = [
  'E_WORKSPACE_UNKNOWN',
  'E_WORKSPACE_UNAVAILABLE',
  'E_PATH_INVALID',
  'E_PATH_OUTSIDE',
  'E_NOT_FOUND',
  'E_NOT_A_FILE',
] as const;
export type GuardErrorCode = (typeof GUARD_ERROR_CODES)[number];

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// Names Win32 cannot hold as files: `a.md:x` is an NTFS stream, `x.` and `x ` are trimmed, and `con.md` or
// `nul .md` open a device. Refused only on Windows: on macOS `3:4 meeting.md` is a normal note (Finder shows
// the colon as a slash), and hiding it there would make the user's own notes vanish from the app.
const WINDOWS_RESERVED_CHARS = /[:<>"|?*]/;
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i;

function relPathProblem(value: string): string | null {
  if (CONTROL_CHARS.test(value)) return 'control character';
  if (value.includes('\\')) return 'backslash';
  if (value.startsWith('/')) return 'absolute path';
  if (/^[A-Za-z]:/.test(value)) return 'drive letter';
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '') return 'empty segment';
    if (segment === '.' || segment === '..') return 'dot segment';
    if (segment.length > 255) return 'segment too long';
    if (segment.startsWith('.')) return 'hidden segment';
  }
  if (!/\.md$/i.test(segments.at(-1) ?? '')) return 'not a .md file';
  return null;
}

function windowsProblem(value: string): string | null {
  if (WINDOWS_RESERVED_CHARS.test(value)) return 'reserved character';
  for (const segment of value.split('/')) {
    if (segment.endsWith('.') || segment.endsWith(' ')) return 'trailing dot or space';
    if (WINDOWS_DEVICE.test(segment)) return 'reserved device name';
  }
  return null;
}

/** A RelMdPath this OS can also hold as a plain file: what main's guard and the note lister accept. */
export function usableNotePath(value: string, platform: string): boolean {
  return relPathProblem(value) === null && (platform !== 'win32' || windowsProblem(value) === null);
}

export const RelMdPath = z
  .string()
  .min(1)
  .max(1024)
  .superRefine((value, ctx) => {
    const problem = relPathProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });
