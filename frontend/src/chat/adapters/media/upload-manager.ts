import type { Logger } from '../../../platform/logger';
import type { ChatEngine } from '../../application/chat-engine';
import { createAttachmentCoordinator, MAX_ATTACHMENT_RETRIES } from '../../application/attachments';
import type { OutboxEntry } from '../../../shared/domain/chat-domain';
import { MediaError, type MediaClient, type MediaClientOptions } from './media-api';
import { readChunk } from './read-chunks';
import type { UploadOptions } from './uploader';

export const MAX_UPLOAD_RETRIES = MAX_ATTACHMENT_RETRIES;

export interface UploadManagerDeps {
  user: string;
  device: string;
  engine: Pick<ChatEngine, 'outbox' | 'uploaded' | 'uploadFailed' | 'recordAttachmentHash'>;
  resolveSource(source: string): string | null;
  log: Logger;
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
  kick(base: string | null): void;
  startOne(base: string, entry: OutboxEntry): void;
  abort(): void;
  stop(): void;
  failAll(): void;
  resetAttempts(clientMsgId: string): void;
}

/** Adapts native file and HTTP operations to the application attachment policy. */
export function createUploadManager(deps: UploadManagerDeps): UploadManager {
  let base: string | null = null;
  const coordinator = createAttachmentCoordinator({
    entries: () => [...deps.engine.outbox.values()],
    entry: (id) => deps.engine.outbox.get(id),
    recordHash: (id, hash) => deps.isCurrent() ? deps.engine.recordAttachmentHash(id, hash) : Promise.resolve(false),
    uploaded: (id, mediaId) => deps.isCurrent() ? deps.engine.uploaded(id, mediaId) : false,
    uploadFailed: (id) => deps.isCurrent() ? deps.engine.uploadFailed(id) : false,
    retryEntry: () => false,
    inspect: async (source) => {
      const path = deps.resolveSource(source);
      if (!path) return null;
      const stat = await deps.statFile(path).catch(() => null);
      return stat ? { isFile: stat.isFile(), size: stat.size } : null;
    },
    hash: async (source) => {
      const path = deps.resolveSource(source);
      return path ? deps.hash(path).catch(() => null) : null;
    },
    upload: async (entry, signal, progress) => {
      const attachment = entry.attachment!;
      const path = deps.resolveSource(attachment.source);
      if (!deps.isCurrent() || signal.aborted || !path || !base || !attachment.sha256) return { ok: false, retryable: false, reason: 'E_ATTACHMENT_UNREADABLE' };
      try {
        const api = deps.makeMedia({ base, user: deps.user, device: deps.device, signal });
        const result = await deps.upload({
          file: { size: attachment.size, sha256: attachment.sha256, mime: attachment.mime, name: attachment.name },
          api, read: (range) => readChunk(path, range), signal, onProgress: progress,
        });
        return { ok: true, mediaId: result.mediaId };
      } catch (err) {
        const reason = err instanceof MediaError ? err.kind : 'io';
        return { ok: false, retryable: reason === 'unavailable', reason };
      }
    },
    schedule: deps.schedule,
    progress: (id, done, total) => { if (deps.isCurrent()) deps.progress(id, done, total); },
    now: deps.now,
    onRetry: (id, attempt) => deps.log.child({ clientMsgId: id }).warn('chat.upload_retry', { attempt: attempt - 1 }),
    onUploaded: (id) => deps.log.child({ clientMsgId: id }).info('chat.upload_done'),
    onFailed: (id, reason) => deps.log.child({ clientMsgId: id }).warn('chat.upload_failed', { reason }),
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
