import type { Logger } from '@platform/logger';
import type { ChatEngine } from '@chat/application/engine/chat-engine';
import { createAttachmentCoordinator } from '@chat/application/attachments/attachments';
import type { OutboxEntry } from '@chat/application/engine/persistence';
import type { ChunkRange } from './chunks';
import { MediaError } from './media-api';
import type { MediaApi, UploadOptions } from './uploader';

export interface UploadManager {
  kick(base: string | null): void;
  startOne(base: string, entry: OutboxEntry): void;
  abort(): void;
  stop(): void;
  failAll(): void;
  resetAttempts(clientMsgId: string): void;
}

/** What both platforms share: the engine, the session guard, the clock and the transfer itself. */
export interface UploadCoordinationDeps {
  engine: Pick<ChatEngine, 'outbox' | 'uploaded' | 'uploadFailed' | 'recordAttachmentHash'>;
  log: Logger;
  isCurrent(): boolean;
  progress(clientMsgId: string, done: number, total: number): void;
  upload(opts: UploadOptions): Promise<{ mediaId: string }>;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  /** An upload was refused because the account session ended (media answered 401). */
  sessionEnded?(): void;
}

/** What differs: where the bytes of an attachment source come from. `S` is the resolved source (a path, a Blob). */
export interface UploadSourceIo<S> {
  resolve(source: string): S | null;
  /** Null when the source can't be read at all. */
  inspect(source: S): Promise<{ isFile: boolean; size: number } | null>;
  /** Null when the source can't be read to the end. */
  hash(source: S): Promise<string | null>;
  read(source: S, range: ChunkRange): Promise<{ bytes: Uint8Array; sha256: string }>;
  makeApi(base: string, signal: AbortSignal): MediaApi;
}

/** Adapts a platform's reads and HTTP client to the application attachment policy. */
export function coordinateUploads<S>(deps: UploadCoordinationDeps, io: UploadSourceIo<S>): UploadManager {
  let base: string | null = null;
  const coordinator = createAttachmentCoordinator({
    entries: () => [...deps.engine.outbox.values()],
    entry: (id) => deps.engine.outbox.get(id),
    recordHash: (id, hash) => deps.isCurrent() ? deps.engine.recordAttachmentHash(id, hash) : Promise.resolve(false),
    uploaded: (id, mediaId) => deps.isCurrent() ? deps.engine.uploaded(id, mediaId) : false,
    uploadFailed: (id) => deps.isCurrent() ? deps.engine.uploadFailed(id) : false,
    retryEntry: () => false,
    inspect: async (source) => {
      const resolved = io.resolve(source);
      return resolved === null ? null : io.inspect(resolved);
    },
    hash: async (source) => {
      const resolved = io.resolve(source);
      return resolved === null ? null : io.hash(resolved);
    },
    upload: async (entry, signal, progress) => {
      const attachment = entry.attachment!;
      const resolved = io.resolve(attachment.source);
      if (!deps.isCurrent() || signal.aborted || resolved === null || !base || !attachment.sha256) return { ok: false, retryable: false, reason: 'E_ATTACHMENT_UNREADABLE' };
      try {
        const api = io.makeApi(base, signal);
        const result = await deps.upload({
          file: { size: attachment.size, sha256: attachment.sha256, mime: attachment.mime, name: attachment.name },
          api, read: (range) => io.read(resolved, range), signal, onProgress: progress,
        });
        return { ok: true, mediaId: result.mediaId };
      } catch (err) {
        const reason = err instanceof MediaError ? err.kind : 'io';
        // Sign out now, not once the failed outcome is saved: a store that can't save it must not keep the session open.
        if (reason === 'session_ended') deps.sessionEnded?.();
        return { ok: false, retryable: reason === 'unavailable', reason };
      }
    },
    schedule: deps.schedule,
    progress: (id, done, total) => { if (deps.isCurrent()) deps.progress(id, done, total); },
    now: deps.now,
    onRetry: (id, attempt) => deps.log.child({ clientMsgId: id }).warn('chat.upload_retry', { attempt: attempt - 1 }),
    onUploaded: (id) => deps.log.child({ clientMsgId: id }).info('chat.upload_done'),
    onFailed: (id, reason) => {
      deps.log.child({ clientMsgId: id }).warn('chat.upload_failed', { reason });
    },
  });
  return {
    kick(next) { base = next; coordinator.kick(Boolean(next && deps.isCurrent())); },
    startOne(next) { base = next; coordinator.kick(Boolean(deps.isCurrent())); },
    abort() { base = null; coordinator.kick(false); },
    stop() { base = null; coordinator.stop(); },
    failAll() { base = null; coordinator.failUnavailable(); },
    resetAttempts(id) { coordinator.resetAttempts(id); },
  };
}
