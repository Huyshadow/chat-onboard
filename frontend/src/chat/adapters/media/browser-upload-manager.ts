import type { BrowserMediaClientOptions } from './media-api';
import { hashBlob, readBlobChunk } from './blob-chunks';
import type { MediaApi } from './uploader';
import { coordinateUploads, type UploadManager } from './upload-coordination';
import type { UploadManagerDeps } from './upload-manager';

export type BrowserUploadManagerDeps = Omit<UploadManagerDeps, 'user' | 'device' | 'resolveSource' | 'makeMedia' | 'hash' | 'statFile'> & {
  resolveBlob(source: string): Blob | null;
  makeMedia(opts: BrowserMediaClientOptions): MediaApi;
};

/** The browser sibling of the desktop manager: attachment bytes come from a Blob the page handed over, and the cookie authenticates the requests. */
export function createBrowserUploadManager(deps: BrowserUploadManagerDeps): UploadManager {
  return coordinateUploads<Blob>(deps, {
    resolve: (source) => deps.resolveBlob(source),
    inspect: async (blob) => ({ isFile: true, size: blob.size }),
    hash: (blob) => hashBlob(blob).catch(() => null),
    read: readBlobChunk,
    makeApi: (base, signal) => deps.makeMedia({ base, signal }),
  });
}
