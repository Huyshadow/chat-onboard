import type { Logger } from '../platform/logger';
import { backoffDelay } from './application/backoff';
import type { ChatEngine } from './application/chat-engine';
import type { OutboxEntry } from '../shared/ipc/dal';
import { MediaError, type MediaClient, type MediaClientOptions } from './media/media-api';
import { readChunk } from './media/read-chunks';
import type { UploadOptions } from './media/uploader';
import { ReplyError } from './reply-error';

const PROGRESS_INTERVAL_MS = 100;
// With backoff capped at 16 s this is a few minutes of an unreachable media service. After that the message
// is failed rather than holding its conversation's queue indefinitely; the user can discard it and resend.
export const MAX_UPLOAD_RETRIES = 8;

export interface UploadManagerDeps {
  user: string;
  device: string;
  engine: Pick<ChatEngine, 'outbox' | 'uploaded' | 'uploadFailed' | 'recordAttachmentHash'>;
  log: Logger;
  /** Saves the outbox once the first attempt recorded a file's sha256. */
  saveState(): void;
  /** False once the session this manager belongs to was replaced: a stale upload stops reporting. */
  isCurrent(): boolean;
  progress(clientMsgId: string, done: number, total: number): void;
  makeMedia(opts: MediaClientOptions): MediaClient;
  upload(opts: UploadOptions): Promise<{ mediaId: string }>;
  hash(file: string): Promise<string>;
  statFile(file: string): Promise<{ isFile(): boolean; size: number }>;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
}

export interface UploadManager {
  /** Starts every uploading entry not already running, against this media base. */
  kick(base: string | null): void;
  /** Starts one entry unless it is already running. */
  startOne(base: string, entry: OutboxEntry): void;
  /** Aborts what runs and cancels waiting retries; the entries stay 'uploading' for the next HELLO_OK. */
  abort(): void;
  /** This server shares no files: an upload waiting for one would hold its conversation's queue forever. */
  failAll(): void;
  /** A retried entry starts from a fresh retry budget. */
  resetAttempts(clientMsgId: string): void;
}

export function createUploadManager(deps: UploadManagerDeps): UploadManager {
  const running = new Map<string, AbortController>();
  const attempts = new Map<string, number>();
  const retries = new Set<() => void>();
  let base: string | null = null;

  function abort() {
    for (const c of running.values()) c.abort();
    running.clear();
    for (const cancel of retries) cancel();
    retries.clear();
  }

  function kick(next: string | null) {
    base = next;
    if (!deps.isCurrent() || !base) return;
    for (const entry of deps.engine.outbox.values()) {
      if (entry.state === 'uploading' && !running.has(entry.clientMsgId)) void run(base, entry);
    }
  }

  /**
   * Hashes on every attempt: the first records the sha256, a later one (a retry, or a resume after restart)
   * must match it, so a file edited since it was picked is not sent as the old one.
   */
  async function run(mediaBase: string, entry: OutboxEntry) {
    const att = entry.attachment!;
    const id = entry.clientMsgId;
    const ctrl = new AbortController();
    running.set(id, ctrl);
    const ulog = deps.log.child({ clientMsgId: id });
    let lastProgress = 0;
    try {
      const st = await deps.statFile(att.path).catch(() => null);
      if (!st?.isFile() || st.size !== att.size) throw new ReplyError('E_ATTACHMENT_UNREADABLE');
      const sha256 = await deps.hash(att.path).catch(() => {
        throw new ReplyError('E_ATTACHMENT_UNREADABLE');
      });
      if (ctrl.signal.aborted) return;
      if (att.sha256 && sha256 !== att.sha256) throw new ReplyError('E_ATTACHMENT_UNREADABLE');
      if (!att.sha256) {
        deps.engine.recordAttachmentHash(id, sha256);
        deps.saveState();
      }
      const api = deps.makeMedia({ base: mediaBase, user: deps.user, device: deps.device, signal: ctrl.signal });
      const { mediaId } = await deps.upload({
        file: { size: att.size, sha256, mime: att.mime, name: att.name },
        api,
        read: (range) => readChunk(att.path, range),
        signal: ctrl.signal,
        onProgress: (done, total) => {
          const t = deps.now();
          if (done < total && t - lastProgress < PROGRESS_INTERVAL_MS) return;
          lastProgress = t;
          if (deps.isCurrent()) deps.progress(id, done, total);
        },
      });
      if (ctrl.signal.aborted) return;
      attempts.delete(id);
      deps.engine.uploaded(id, mediaId);
      ulog.info('chat.upload_done');
    } catch (err) {
      if (ctrl.signal.aborted) return;
      // Only an unreachable or overloaded server is worth waiting out. Everything else (not ours, too large,
      // a file that changed or vanished, chunks still refused after every round) will not get better.
      const attempt = attempts.get(id) ?? 0;
      if (err instanceof MediaError && err.kind === 'unavailable' && attempt < MAX_UPLOAD_RETRIES) {
        attempts.set(id, attempt + 1);
        ulog.warn('chat.upload_retry', { attempt });
        const cancel = deps.schedule(() => {
          retries.delete(cancel);
          kick(base);
        }, backoffDelay(attempt));
        retries.add(cancel);
        return;
      }
      ulog.warn('chat.upload_failed', { reason: err instanceof MediaError ? err.kind : err instanceof ReplyError ? err.code : 'io' });
      attempts.delete(id);
      deps.engine.uploadFailed(id);
    } finally {
      if (running.get(id) === ctrl) running.delete(id);
    }
  }

  return {
    kick,
    startOne(mediaBase, entry) {
      if (deps.isCurrent() && !running.has(entry.clientMsgId)) void run(mediaBase, entry);
    },
    abort() {
      base = null;
      abort();
    },
    failAll() {
      base = null;
      abort();
      for (const entry of [...deps.engine.outbox.values()]) {
        if (entry.state === 'uploading') deps.engine.uploadFailed(entry.clientMsgId);
      }
    },
    resetAttempts(clientMsgId) {
      attempts.delete(clientMsgId);
    },
  };
}
