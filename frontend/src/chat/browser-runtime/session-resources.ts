import { reactUploadViewOf } from '@shared/domain/chat-domain';
import { createChatClientCore } from '../adapters/server/client-core';
import { mediaBaseUrl } from '../adapters/media/base-url';
import { createBrowserUploadManager } from '../adapters/media/browser-upload-manager';
import { hashBlob, readBlobChunk } from '../adapters/media/blob-chunks';
import { uploadFile } from '../adapters/media/uploader';
import { createCustomReactClient, createReactsClient } from '../adapters/server/reacts-api';
import { createReactLogClient } from '../adapters/server/react-log-api';
import { createDifferenceClient } from '../adapters/server/difference-api';
import type { BlobSourceRegistry } from '../adapters/storage/blob-source-registry';
import type { ChatSessionRecord } from '../adapters/storage/chat-session-store';
import { REACT_EXT, REACT_MIME, sniffReact, stillPathOf } from '@chat/application/reactions/react-uploads';
import { createSessionResources, type AttachmentWiring } from '../session-wiring';
import { onChat } from './chat-events';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';
import { reactStillKey } from './holding';
import { postReacts } from './posts';
import { openStore, signOut } from './tenure';

export function buildSessionResources(rt: RuntimeContext, h: Holding, record: ChatSessionRecord) {
  // A downloaded still is kept by its media id: the pill draws a blob URL made from it, so it is fetched once per rev.
  const keepStill = async (mediaId: string, bytes: Uint8Array) => {
    if (!h.store) throw new Error('react still: no store');
    await h.store.putReactBlob(reactStillKey(mediaId), new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
  };
  const attachments: AttachmentWiring<BlobSourceRegistry> = {
    sources: () => h.sources,
    inspect: (sources, isCurrent) => async (file) => {
      const blob = sources.resolve(file.source);
      return blob?.size === file.size && isCurrent() ? { ...file } : null;
    },
    createUploads: ({ sources, user: _user, device: _device, ...session }) =>
      createBrowserUploadManager({ ...session, resolveBlob: (source) => sources.resolve(source), makeMedia: rt.makeMedia, upload: uploadFile }),
    // The page's own origin forwards /api/media to the media service the chat server named; relative, so it
    // resolves against the Worker's origin.
    mediaBase: (raw) => (mediaBaseUrl(raw) !== null ? '/api' : null),
  };
  const wiring = createSessionResources({
    ...(rt.state.observe && { observe: rt.state.observe }),
    openStore: async () => {
      if (h.preopened) {
        const first = h.preopened;
        h.preopened = null;
        return first;
      }
      return openStore(rt, h, record.dbName, record.deviceId);
    },
    connect: rt.deps.connect,
    // Cap the browser's jittered redial so short outages leave time for catch-up.
    createClient: (opts) => createChatClientCore({ ...opts, reconnectCapMs: 3_000 }),
    getToken: rt.deps.getToken,
    // The Worker can only reach its own origin (CSP connect-src 'self'), so getDifference goes through the web
    // server's /api/difference, the same cookie path as /api/media: the server names the session from the refresh
    // cookie and calls the core with that session's Bearer token. No token is handled here.
    createDifference: (_raw, who) => (rt.deps.createDifference ?? ((w) => createDifferenceClient({ base: '/api', ...w })))(who),
    // The react catalogue goes the same way: /api/reacts on the page's own origin, the web server holds the token.
    createReacts: (_raw, who) => createReactsClient({ base: '/api', ...who, saveStill: keepStill, ...(rt.deps.reactsFetch && { fetch: rt.deps.reactsFetch }) }),
    createCustomReacts: (_raw, who) => createCustomReactClient({ base: '/api', ...who }),
    createReactLog: (_raw, who) => createReactLogClient({ base: '/api', ...who, ...(rt.deps.reactsFetch && { fetch: rt.deps.reactsFetch }) }),
    // Custom react files are kept in IndexedDB until ready (Ruling R5: file_path = the blob key).
    reactFiles: {
      saveStill: (_identity, mediaId, bytes) => keepStill(mediaId, bytes),
      upload: async (row, base, _identity, signal) => {
        const blobs = h.store;
        if (!blobs || row.filePath === null) throw new Error('react upload: no kept file');
        const send = async (blob: Blob, sha256: string, name: 'react' | 'still') => {
          const kind = name === 'react' ? sniffReact(new Uint8Array(await blob.slice(0, 16).arrayBuffer())) : null;
          const { mediaId } = await uploadFile({
            file: { size: blob.size, sha256, mime: kind ? REACT_MIME[kind] : 'image/png', name: `${name}.${kind ? REACT_EXT[kind] : 'png'}`, purpose: 'react' },
            api: rt.makeMedia({ base, signal }), read: (range) => readBlobChunk(blob, range), signal,
          });
          return mediaId;
        };
        const file = await blobs.reactBlob(row.filePath);
        if (!file) throw new Error('react upload: kept file is gone');
        const mediaId = await send(file, row.sha256, 'react');
        const still = await blobs.reactBlob(stillPathOf(row.filePath));
        const stillMediaId = still ? await send(still, await hashBlob(still), 'still') : undefined;
        signal.throwIfAborted();
        return { mediaId, ...(stillMediaId && { stillMediaId }) };
      },
      discard: async (row) => {
        if (row.filePath !== null) await h.store?.deleteReactBlobs([row.filePath, stillPathOf(row.filePath)]);
      },
    },
    reactUploadsChanged: (rows) => {
      if (rt.state.holding === h) rt.post({ type: 'reactUploads', items: rows.map(reactUploadViewOf) });
    },
    onSignedOut: () => { void signOut(rt, false, 'signedOut'); },
    attachments,
    log: rt.log,
    post: (message) => onChat(rt, h, message),
    reactsChanged: (rows) => postReacts(rt, h, rows),
    schedule: rt.schedule,
    now: rt.now,
  });
  return wiring;
}
