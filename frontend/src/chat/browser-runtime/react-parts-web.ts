import type { Logger } from '@platform/logger';
import type { ReactPartFiles } from '@chat/application/reactions/react-part-files';
import { errorFields } from '@shared/observe/counts-hash';
import { noopObserver, type ReactObserver } from '@shared/observe/event';
import { openReactPartCache } from '@shared/react-part-cache';
import { MAX_REACT_PART_BYTES, reactPartLocalPath, reactPartSha } from '@shared/react-part-path';

// The web side of the react part files (react asset sync): the origin's Cache Storage cache `chat-react-parts`, keyed by
// sha256. Not a store of the chat database: raising CHAT_DB_VERSION wipes the browser's chat on upgrade, and parts are a
// cache the server can always give again.

const PART_WRITE_ERROR = { type: 'part_write_failed', component: 'react-parts', retryable: true };

export interface WebReactPartsDeps {
  caches: CacheStorage;
  urls?: Pick<typeof URL, 'createObjectURL'>;
  log?: Pick<Logger, 'warn'>;
  /** `react.part_write_failed` for the collector too (the error as `stack_hash`, never its text). */
  observe?: ReactObserver;
}

const PNG = [0x89, 0x50, 0x4e, 0x47];
const mimeOf = (b: Uint8Array): string => (PNG.every((m, i) => b[i] === m) ? 'image/png' : b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 ? 'image/webp' : 'application/json');

export function createWebReactParts({ caches, urls = URL, log, observe = noopObserver }: WebReactPartsDeps): ReactPartFiles {
  const cache = openReactPartCache(caches);
  // One object URL per sha256 for the life of the page (a pill draws it many times); `has` / `save` make it.
  const made = new Map<string, string>();

  const urlFor = (sha256: string, blob: Blob): string => {
    let url = made.get(sha256);
    if (url === undefined) {
      url = urls.createObjectURL(blob);
      made.set(sha256, url);
    }
    return url;
  };

  return {
    async has(sha256) {
      if (reactPartSha(sha256) !== sha256) return false;
      const blob = await cache.blob(sha256);
      if (!blob) return false;
      urlFor(sha256, blob);
      return true;
    },

    async save(sha256, bytes) {
      if (reactPartSha(sha256) !== sha256) throw new Error('Invalid react part sha256');
      if (bytes.byteLength > MAX_REACT_PART_BYTES) throw new Error('React part too big');
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeOf(bytes) });
      try {
        await cache.put(sha256, blob);
      } catch (err) {
        log?.warn('react.part_write_failed', { sha256: sha256.slice(0, 12), bytes: bytes.byteLength, err });
        observe.emit('react.part_write_failed', { sha256: sha256.slice(0, 12), bytes: bytes.byteLength, stack_hash: errorFields(err, PART_WRITE_ERROR).stack_hash });
        throw err;
      }
      urlFor(sha256, blob);
      return reactPartLocalPath(sha256);
    },

    url(localPath) {
      const sha = reactPartSha(localPath);
      const url = sha === null ? undefined : made.get(sha);
      if (url === undefined) throw new Error('React part not loaded');
      return url;
    },

    async text(localPath) {
      const sha = reactPartSha(localPath);
      if (sha === null) throw new Error('Invalid react part path');
      const blob = await cache.blob(sha);
      if (!blob) throw new Error('React part not found');
      return blob.text();
    },
  };
}
