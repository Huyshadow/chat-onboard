import type { Logger } from '@platform/logger';
import type { ReactPartFiles } from '@chat/application/reactions/react-part-files';
import { errorFields } from '@shared/observe/counts-hash';
import { noopObserver, type ReactObserver } from '@shared/observe/event';
import { MAX_REACT_PART_BYTES, reactPartLocalPath, reactPartSha } from '@shared/react-part-path';

// The web side of the react part files (react asset sync): IndexedDB store `reactParts`, keyed by sha256. It is its own
// small database, not a store of the chat one: raising CHAT_DB_VERSION wipes the browser's chat on upgrade, and parts
// are a cache the server can always give again.

const PART_WRITE_ERROR = { type: 'part_write_failed', component: 'react-parts', retryable: true };

export const REACT_PARTS_DB = 'chat-react-parts';
export const REACT_PARTS_DB_VERSION = 1;
export const REACT_PARTS_STORE = 'reactParts';

export interface WebReactPartsDeps {
  idb: IDBFactory;
  urls?: Pick<typeof URL, 'createObjectURL'>;
  log?: Pick<Logger, 'warn'>;
  /** `react.part_write_failed` for the collector too (the error as `stack_hash`, never its text). */
  observe?: ReactObserver;
}

const PNG = [0x89, 0x50, 0x4e, 0x47];
const mimeOf = (b: Uint8Array): string => (PNG.every((m, i) => b[i] === m) ? 'image/png' : b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 ? 'image/webp' : 'application/json');

const request = <T>(r: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

export function createWebReactParts({ idb, urls = URL, log, observe = noopObserver }: WebReactPartsDeps): ReactPartFiles {
  let opened: Promise<IDBDatabase> | null = null;
  // One object URL per sha256 for the life of the page (a pill draws it many times); `has` / `save` make it.
  const made = new Map<string, string>();

  function db(): Promise<IDBDatabase> {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const open = idb.open(REACT_PARTS_DB, REACT_PARTS_DB_VERSION);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(REACT_PARTS_STORE)) open.result.createObjectStore(REACT_PARTS_STORE);
      };
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('react parts store blocked'));
      open.onsuccess = () => {
        const conn = open.result;
        conn.onversionchange = () => {
          conn.close();
          opened = null;
        };
        resolve(conn);
      };
    }).catch((err: unknown) => {
      opened = null;
      throw err;
    });
    return opened;
  }

  const blobOf = async (sha256: string): Promise<Blob | undefined> => {
    const conn = await db();
    return request<Blob | undefined>(conn.transaction(REACT_PARTS_STORE, 'readonly').objectStore(REACT_PARTS_STORE).get(sha256));
  };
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
      const blob = await blobOf(sha256);
      if (!blob) return false;
      urlFor(sha256, blob);
      return true;
    },

    async save(sha256, bytes) {
      if (reactPartSha(sha256) !== sha256) throw new Error('Invalid react part sha256');
      if (bytes.byteLength > MAX_REACT_PART_BYTES) throw new Error('React part too big');
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeOf(bytes) });
      try {
        const conn = await db();
        const tx = conn.transaction(REACT_PARTS_STORE, 'readwrite');
        const done = new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error ?? new Error('react part write aborted'));
        });
        tx.objectStore(REACT_PARTS_STORE).put(blob, sha256);
        await done;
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
      const blob = await blobOf(sha);
      if (!blob) throw new Error('React part not found');
      return blob.text();
    },
  };
}
