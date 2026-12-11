import type { IndexedDbStore } from '../indexeddb-store';
import type { MetaRow, ReactRow, ReactUploadRow } from '../indexeddb-schema';
import type { StoreContext } from './context';
import type { ReactRecord } from '@shared/domain/chat-domain';

/** A row stored before `parts` existed has none. */
const withParts = (row: ReactRow): ReactRow => (row.parts === undefined ? { ...row, parts: {} } : row);

/** Same rev = same bytes: the saved files (`localPath`) of the stored row stay; a new rev drops them, to be downloaded again. */
function mergeParts(old: ReactRow | undefined, row: ReactRecord): ReactRecord['parts'] {
  if (!old || old.rev !== row.rev) return row.parts;
  const parts: ReactRecord['parts'] = {};
  for (const [name, part] of Object.entries(row.parts) as [keyof ReactRecord['parts'], NonNullable<ReactRecord['parts'][keyof ReactRecord['parts']]>][]) {
    const localPath = part.localPath ?? old.parts?.[name]?.localPath;
    parts[name] = localPath === undefined ? part : { ...part, localPath };
  }
  return parts;
}

/** The reaction catalogue: reacts by key, the custom uploads in flight and their blobs (v1/5, §6.5). */
export function catalogueMethods(ctx: StoreContext): Pick<IndexedDbStore, 'upsertReacts' | 'reacts' | 'myReacts' | 'reactsRev' | 'reactUploads' | 'saveReactUpload' | 'deleteReactUpload' | 'finishReactUpload' | 'putReactBlob' | 'reactBlob' | 'deleteReactBlobs' | 'setReactStill' | 'setReactPart'> {
  const { read, writeTx } = ctx;
  return {
    async upsertReacts(rows, catalogueRev) {
      await writeTx(catalogueRev === undefined ? ['reacts'] : ['reacts', 'meta'], (tx) => {
        const store = tx.objectStore('reacts');
        for (const row of rows) {
          const get = store.get(row.reactKey) as IDBRequest<ReactRow | undefined>;
          get.onsuccess = () => {
            const old = get.result;
            // Only a version at least as new replaces a row; its still stays unless the bytes changed (§6.5).
            if (old && row.rev < old.rev) return;
            const staticPath = old && old.sha256 === row.sha256 ? (old.staticPath ?? row.staticPath) : row.staticPath;
            store.put({ ...row, staticPath, parts: mergeParts(old, row) } satisfies ReactRow);
          };
        }
        if (catalogueRev !== undefined) tx.objectStore('meta').put({ k: 'reactsRev', v: catalogueRev } satisfies MetaRow);
        return () => undefined;
      });
    },
    async reacts() {
      const rows = await read('reacts', (s) => s.getAll() as IDBRequest<ReactRow[]>);
      return rows.map(withParts).sort((a, b) => (a.reactId < b.reactId ? -1 : a.reactId > b.reactId ? 1 : 0));
    },
    async myReacts(ownerId) {
      const rows = await read('reacts', (s) => s.index('ownerId').getAll(ownerId) as IDBRequest<ReactRow[]>);
      return rows.filter((r) => !r.deleted).map(withParts).sort((a, b) => (a.reactId < b.reactId ? -1 : a.reactId > b.reactId ? 1 : 0));
    },
    async reactsRev() {
      const row = await read('meta', (s) => s.get('reactsRev') as IDBRequest<MetaRow | undefined>);
      return row?.k === 'reactsRev' ? row.v : 0;
    },
    async reactUploads() {
      const rows = await read('reactUploads', (s) => s.getAll() as IDBRequest<ReactUploadRow[]>);
      return rows.sort((a, b) => b.createdAt - a.createdAt || (a.uploadId < b.uploadId ? -1 : 1));
    },
    async saveReactUpload(row) {
      await writeTx(['reactUploads'], (tx) => {
        tx.objectStore('reactUploads').put({ ...row } satisfies ReactUploadRow);
        return () => undefined;
      });
    },
    async deleteReactUpload(uploadId) {
      await writeTx(['reactUploads', 'reactUploadBlobs'], (tx) => {
        tx.objectStore('reactUploads').delete(uploadId);
        return () => undefined;
      });
    },
    async finishReactUpload(uploadId, react) {
      // Ready (§6.5): the react and the upload row's removal are ONE transaction.
      await writeTx(['reacts', 'reactUploads'], (tx) => {
        const store = tx.objectStore('reacts');
        const get = store.get(react.reactKey) as IDBRequest<ReactRow | undefined>;
        get.onsuccess = () => {
          const old = get.result;
          if (old && react.rev < old.rev) return;
          store.put({ ...react, staticPath: old && old.sha256 === react.sha256 ? (old.staticPath ?? react.staticPath) : react.staticPath, parts: mergeParts(old, react) } satisfies ReactRow);
        };
        tx.objectStore('reactUploads').delete(uploadId);
        return () => undefined;
      });
    },
    /** Web (Ruling R5): the picked file (and a Lottie still) kept until the upload is ready, by blob key. */
    async putReactBlob(key, blob) {
      await writeTx(['reactUploadBlobs'], (tx) => {
        tx.objectStore('reactUploadBlobs').put(blob, key);
        return () => undefined;
      });
    },
    reactBlob(key) {
      return read('reactUploadBlobs', (s) => s.get(key) as IDBRequest<Blob | undefined>);
    },
    async deleteReactBlobs(keys) {
      await writeTx(['reactUploadBlobs'], (tx) => {
        for (const k of keys) tx.objectStore('reactUploadBlobs').delete(k);
        return () => undefined;
      });
    },
    async setReactStill(reactKey, rev, staticPath) {
      return writeTx(['reacts'], (tx) => {
        const store = tx.objectStore('reacts');
        let saved = false;
        const get = store.get(reactKey) as IDBRequest<ReactRow | undefined>;
        get.onsuccess = () => {
          const row = get.result;
          if (!row || row.rev !== rev) return;
          store.put({ ...row, staticPath } satisfies ReactRow);
          saved = true;
        };
        return () => saved;
      });
    },
    async setReactPart(reactKey, rev, part, localPath) {
      // One readwrite transaction: get, check the rev and the part, put. Nothing else writes the store between the two.
      return writeTx(['reacts'], (tx) => {
        const store = tx.objectStore('reacts');
        let saved = false;
        const get = store.get(reactKey) as IDBRequest<ReactRow | undefined>;
        get.onsuccess = () => {
          const row = get.result;
          const current = row?.parts?.[part];
          if (!row || row.rev !== rev || !current) return;
          store.put({ ...row, parts: { ...row.parts, [part]: { ...current, localPath } } } satisfies ReactRow);
          saved = true;
        };
        return () => saved;
      });
    },
  };
}
