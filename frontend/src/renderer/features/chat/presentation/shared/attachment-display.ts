import type { ChatAttachment, ChatMessage } from '@renderer/features/chat/ports/desktop-chat';
import { UUID_PATTERN } from '@shared/limits';

export interface UploadProgress {
  done: number;
  total: number;
}

const MEDIA_ID = UUID_PATTERN;

/** Only a well-formed id becomes a URL; main checks again, this keeps a junk id from becoming a request at all. */
export function mediaUrl(mediaId: string): string | null {
  return MEDIA_ID.test(mediaId) ? `media://m/${mediaId}` : null;
}

/** The browser's media route (the page's own origin, authorised by its cookie); the same well-formed-id rule as `mediaUrl`. */
export function webMediaUrl(mediaId: string): string | null {
  return MEDIA_ID.test(mediaId) ? `/api/media/${mediaId}` : null;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function percent(progress: UploadProgress | undefined): number | null {
  if (!progress || progress.total <= 0) return null;
  return Math.min(100, Math.floor((progress.done / progress.total) * 100));
}

export type AttachmentDisplay =
  | { as: 'uploading'; name: string; size: string }
  | { as: 'notSent'; name: string; size: string }
  | { as: 'image' | 'video'; src: string; name: string }
  | { as: 'file'; name: string; size: string; mediaId: string | null };

/** What to draw for an attachment. A file the page cannot load (bad id, a 404 already seen) falls back to a plain row. */
export function displayFor(a: ChatAttachment, failed: boolean, state: ChatMessage['state'], urlFor: (mediaId: string) => string | null = mediaUrl): AttachmentDisplay {
  // A failed upload never got a media id; it is a dead row, not a progress bar that never moves.
  if (a.mediaId === null) return { as: state === 'failed' ? 'notSent' : 'uploading', name: a.name, size: formatSize(a.size) };
  const src = urlFor(a.mediaId);
  if (!failed && src && (a.kind === 'image' || a.kind === 'video')) return { as: a.kind, src, name: a.name };
  return { as: 'file', name: a.name, size: formatSize(a.size), mediaId: src ? a.mediaId : null };
}

/** A short type badge for a file row ("PDF", "ZIP"); "FILE" when the name says nothing usable. */
export function fileBadge(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  return /^[a-z0-9]{1,4}$/i.test(ext) ? ext.toUpperCase() : 'FILE';
}

/** Before the first progress event the file is still being hashed: say so rather than show an empty bar. */
export function uploadLabel(progress: UploadProgress | undefined): string {
  const pct = percent(progress);
  return pct === null ? 'Preparing…' : `Uploading… ${pct}%`;
}

export function composerHint(draft: string): string {
  return draft.trim() === '' ? 'Enter to send · Shift+Enter for a new line' : 'Attach sends this text as the caption.';
}
