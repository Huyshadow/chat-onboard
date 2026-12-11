import { REACT_PARTS_DB, REACT_PARTS_DB_VERSION, REACT_PARTS_STORE, reactPartSha } from '@shared/react-part-path';
import type { PageProbe } from '../../ports/page-probe';
import type { ReactPartSource } from '../../ports/react-part-source';
import { createPartSource } from '../part-source';

/**
 * Web: the parts live in the page origin's IndexedDB database `chat-react-parts` (the chat Worker writes it; the page reads the same
 * database). A part's object URL exists once the page has read it, so `url` answers null until then and `whenUrlReady` tells the
 * pill when it can draw. The Lottie JSON is read straight from the blob and handed to the animation worker as data (the CSP's
 * connect-src stays 'self').
 */
export function createWebPartSource(deps: { idb: IDBFactory; urls?: Pick<typeof URL, 'createObjectURL'>; probe?: PageProbe }): ReactPartSource {
  const urls = deps.urls ?? URL;
  let opened: Promise<IDBDatabase> | null = null;
  const db = (): Promise<IDBDatabase> => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const open = deps.idb.open(REACT_PARTS_DB, REACT_PARTS_DB_VERSION);
      // Same as the Worker's: whichever side opens the database first creates the store.
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(REACT_PARTS_STORE)) open.result.createObjectStore(REACT_PARTS_STORE);
      };
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('react parts store blocked'));
      open.onsuccess = () => {
        const conn = open.result;
        conn.onversionchange = () => { conn.close(); opened = null; };
        resolve(conn);
      };
    }).catch((err: unknown) => {
      opened = null;
      throw err;
    });
    return opened;
  };
  const blobOf = async (sha: string): Promise<Blob | undefined> => {
    const conn = await db();
    return new Promise((resolve, reject) => {
      const r = conn.transaction(REACT_PARTS_STORE, 'readonly').objectStore(REACT_PARTS_STORE).get(sha) as IDBRequest<Blob | undefined>;
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  };

  const made = new Map<string, string>();
  const reading = new Map<string, Promise<boolean>>();
  const read = (sha: string): Promise<boolean> => {
    let p = reading.get(sha);
    if (!p) {
      p = blobOf(sha).then((blob) => {
        if (!blob) return false;
        if (!made.has(sha)) made.set(sha, urls.createObjectURL(blob));
        return true;
      }).catch(() => false);
      reading.set(sha, p);
      // A part not saved yet (or a failed read) is asked again next time.
      void p.then((ok) => { if (!ok) reading.delete(sha); });
    }
    return p;
  };

  return createPartSource({
    url: (localPath) => {
      const sha = reactPartSha(localPath);
      return sha === null ? null : made.get(sha) ?? null;
    },
    text: async (localPath) => {
      const sha = reactPartSha(localPath);
      if (sha === null) throw new Error('Invalid react part path');
      const blob = await blobOf(sha);
      if (!blob) throw new Error('React part not found');
      return blob.text();
    },
    whenUrlReady: (localPath, cb) => {
      const sha = reactPartSha(localPath);
      let live = true;
      if (sha !== null) void read(sha).then((ok) => { if (ok && live) cb(); });
      return () => { live = false; };
    },
    ...(deps.probe && { observer: () => deps.probe!.observer() }),
  });
}
