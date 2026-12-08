import { open } from 'node:fs/promises';
import { MAX_REACT_BYTES } from '@shared/domain/chat-domain';
import path from 'node:path';
import { mediaBaseUrl } from '@chat/adapters/media/base-url';
import { createMediaClient, MediaError, type MediaClient, type MediaClientOptions } from '@chat/adapters/media/media-api';
import type { Logger } from '@platform/logger';
import { createMediaCache, removeMediaCache, type MediaCache } from '../media/media-cache';
import type { ResolvedMedia } from '../media/media-protocol';
import type { ChatHost } from './chat-host';
import type { DbHost } from '../db/db-host';

export interface ChatIdentityView {
  chatDir: string;
  user: string;
  device: string;
}

export interface ChatMediaDeps {
  db: Pick<DbHost, 'mediaInfo' | 'openTarget'>;
  chat: Pick<ChatHost, 'status'>;
  log: Logger;
  /** The signed-in identity as main's own settings say, or null when chat is off. */
  identity(): ChatIdentityView | null;
  /** The device's access token: the media service checks it, as the chat connection's. */
  getToken(): Promise<string>;
  createClient?(opts: MediaClientOptions): Pick<MediaClient, 'getRange'>;
  createCache?(dir: string): MediaCache;
}

export function mediaDirFor(chatDir: string): string {
  return path.join(chatDir, 'media');
}

export function createChatMedia(deps: ChatMediaDeps) {
  const makeClient = deps.createClient ?? createMediaClient;
  const makeCache = deps.createCache ?? ((dir: string) => createMediaCache({ dir, log: deps.log }));
  let current: { dir: string; cache: MediaCache } | null = null;

  function cacheFor(chatDir: string): MediaCache {
    const dir = mediaDirFor(chatDir);
    if (current?.dir !== dir) current = { dir, cache: makeCache(dir) };
    return current.cache;
  }

  /**
   * Everything that decides where bytes come from and where they go is main's own: the identity from
   * settings, the cache from that identity, the base URL through the same loopback rule the chat process
   * applies. The database must be open for that same identity (a switch leaves the old one open for a moment), and only says whether a stored message points at this id; an answer that arrives
   * after the identity changed (a switch in flight) is dropped, not cached under the new one.
   */
  const dbServes = (who: ChatIdentityView): boolean => {
    const target = deps.db.openTarget();
    return target !== null && path.dirname(target.file) === who.chatDir && target.user === who.user;
  };

  async function resolve(mediaId: string): Promise<ResolvedMedia | null> {
    const who = deps.identity();
    if (!who || !dbServes(who)) return null;
    const m = await deps.db.mediaInfo(mediaId);
    if (!m) return null;
    const now = deps.identity();
    if (!now || now.chatDir !== who.chatDir || now.user !== who.user || now.device !== who.device || !dbServes(who)) return null;
    const advertised = deps.chat.status().mediaBase;
    const base = advertised === null ? null : mediaBaseUrl(advertised);
    if (advertised !== null && base === null) deps.log.warn('media.base_refused');
    // Offline (or refused): whatever is already cached still plays; a missing chunk fails that one request.
    const client = base ? makeClient({ base, user: who.user, device: who.device, token: deps.getToken }) : null;
    return {
      name: m.name,
      size: m.size,
      mime: m.mime,
      sha256: m.sha256,
      cache: cacheFor(who.chatDir),
      fetchRange: (start, end) => (client ? client.getRange(mediaId, start, end) : Promise.reject(new MediaError('unavailable', null))),
    };
  }

  async function resolveReactStill(mediaId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const who = deps.identity();
    if (!who || !dbServes(who)) return null;
    const file = await open(path.join(who.chatDir, 'react-stills', mediaId), 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_REACT_BYTES) return null;
      const bytes = await file.readFile();
      const now = deps.identity();
      return now?.chatDir === who.chatDir && dbServes(who) ? new Uint8Array(bytes) : null;
    } finally {
      await file.close();
    }
  }

  async function signedOut(chatDir: string): Promise<void> {
    const dir = mediaDirFor(chatDir);
    if (current?.dir === dir) {
      // In-flight requests hold this object; disposing it makes them fail instead of re-creating the folder.
      current.cache.dispose();
      current = null;
    }
    await removeMediaCache(dir);
  }

  return { resolve, resolveReactStill, signedOut };
}
