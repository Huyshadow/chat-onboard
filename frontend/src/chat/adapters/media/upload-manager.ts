import type { Logger } from '@platform/logger';
import type { ChatEngine } from '@chat/application/chat-engine';
import { MAX_ATTACHMENT_RETRIES } from '@chat/application/attachments';
import type { MediaClient, MediaClientOptions } from './media-api';
import { readChunk } from './read-chunks';
import type { UploadOptions } from './uploader';
import { coordinateUploads, type UploadManager } from './upload-coordination';

export type { UploadManager } from './upload-coordination';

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

/** Adapts native file and HTTP operations to the application attachment policy. */
export function createUploadManager(deps: UploadManagerDeps): UploadManager {
  return coordinateUploads<string>(deps, {
    resolve: (source) => deps.resolveSource(source),
    inspect: async (path) => {
      const stat = await deps.statFile(path).catch(() => null);
      return stat ? { isFile: stat.isFile(), size: stat.size } : null;
    },
    hash: (path) => deps.hash(path).catch(() => null),
    read: readChunk,
    makeApi: (base, signal) => deps.makeMedia({ base, user: deps.user, device: deps.device, signal }),
  });
}
