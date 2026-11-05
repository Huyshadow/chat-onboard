import { foldTerm } from '../../../../shared/text/fold';
import type { IdbEnv, StoredMessage } from '../adapters/cache/cache-db';
import { CachedMessage, type SearchHit } from '../adapters/cache/cache-schema';

export const MAX_SEARCH_HITS = 50;

export type { SearchHit };

/** Every folded query word must appear in the folded body: "tieng viet" finds "tiếng Việt". */
export function bodyMatcher(query: string): ((folded: string) => boolean) | null {
  const words = foldTerm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return (folded) => words.every((w) => folded.includes(w));
}

/**
 * Walks one identity's cached messages with a cursor (never loads the whole store at once) and keeps
 * the newest hits. Runs inside the search Web Worker, which opens the same database as the page.
 */
export async function searchCache(db: IDBDatabase, env: IdbEnv, identity: string, query: string, limit = MAX_SEARCH_HITS): Promise<SearchHit[]> {
  const match = bodyMatcher(query);
  if (!match) return [];
  const range = env.IDBKeyRange.bound([identity, 0, 0], [identity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
  const hits: SearchHit[] = [];
  await new Promise<void>((resolve, reject) => {
    const request = db.transaction('messages', 'readonly').objectStore('messages').openCursor(range);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve();
      // A row that throws here would leave this promise unsettled and hang every later search on it. Only a
      // row that matches is parsed: the scan itself reads one string field, whatever the row holds.
      const row = cursor.value as Partial<StoredMessage> | null;
      const folded = typeof row?.folded === 'string' ? row.folded : typeof row?.body === 'string' ? foldTerm(row.body) : null;
      if (folded !== null && match(folded)) {
        const parsed = CachedMessage.safeParse(row);
        if (parsed.success) {
          const m = parsed.data;
          hits.push({ convId: m.convId, seq: m.seq, sender: m.sender, body: m.body, ts: m.ts });
        }
      }
      cursor.continue();
    };
  });
  hits.sort((a, b) => b.ts - a.ts);
  return hits.slice(0, limit);
}
