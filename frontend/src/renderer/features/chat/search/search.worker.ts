import { openChatCache, type ChatCache } from '../adapters/cache/cache-db';
import { SearchRequest, type SearchReply } from '../adapters/cache/cache-schema';
import { searchCache } from './search-core';

// A dedicated Web Worker: no DOM, no Node (nodeIntegrationInWorker is false), same origin as the page,
// so it can open the page's IndexedDB. It keeps the scan off the UI thread while you type.

let cache: Promise<ChatCache> | null = null;

self.onmessage = async (event: MessageEvent<unknown>) => {
  const parsed = SearchRequest.safeParse(event.data);
  if (!parsed.success) return;
  const { requestId, identity, query } = parsed.data;
  try {
    cache ??= openChatCache();
    const db = (await cache).db;
    const hits = await searchCache(db, { indexedDB, IDBKeyRange }, identity, query);
    self.postMessage({ requestId, ok: true, hits } satisfies SearchReply);
  } catch {
    cache = null;
    self.postMessage({ requestId, ok: false, hits: [] } satisfies SearchReply);
  }
};
