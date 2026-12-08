import type { ConversationTitle, DirectoryPort } from './directory-port';

/** Where the chat list's names and titles are kept between sessions (the chat runtime's `conversations` table). */
export interface TitleCache {
  save(items: ConversationTitle[]): void;
  /** The web keeps the rows in the page; the desktop asks its database. */
  load(): ConversationTitle[] | Promise<ConversationTitle[]>;
}

/**
 * The offline chat list (spec step 4): every successful title load is kept, and when the account service cannot
 * be reached the list is answered from what was kept, so the chat list shows names and titles with no network
 * instead of an error. Only `conversations` changes; the other calls need the service.
 */
export function withOfflineTitles(directory: DirectoryPort, cache: TitleCache): DirectoryPort {
  return {
    ...directory,
    async conversations() {
      const res = await directory.conversations();
      if (res.ok) {
        cache.save(res.data.items);
        return res;
      }
      const kept = await cache.load();
      return kept.length > 0 ? { ok: true, data: { items: kept } } : res;
    },
  };
}
