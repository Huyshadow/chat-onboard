import { MAX_ATTACHMENT_RETRIES } from '@chat/application/attachments/attachments';
import type { MediaClient, MediaClientOptions } from './media-api';
import { readChunk } from './read-chunks';
import { coordinateUploads, type UploadCoordinationDeps, type UploadManager } from './upload-coordination';

export type { UploadManager } from './upload-coordination';

export const MAX_UPLOAD_RETRIES = MAX_ATTACHMENT_RETRIES;

export interface UploadManagerDeps extends UploadCoordinationDeps {
  user: string;
  device: string;
  resolveSource(source: string): string | null;
  makeMedia(opts: MediaClientOptions): MediaClient;
  hash(file: string): Promise<string>;
  statFile(file: string): Promise<{ isFile(): boolean; size: number }>;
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
