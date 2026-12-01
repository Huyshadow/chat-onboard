import type { StoredMessage } from '@shared/domain/chat-domain';
import type { Receipt } from './chat-engine';
import type { SyncStorage } from './sync-storage';

/** The server's history page (GET /history): at most 50, so a shorter page means nothing older is left. */
export const HISTORY_PAGE = 50;

/** One message's reacts on a history page (F8): every member's count at `reactionRev`. */
export interface HistoryReactionsIn { convId: number; serverId: number; rows: { userId: string; reactKey: string; count: number }[]; reactionRev: number }

/** A history page as the HTTP adapter hands it over (adapters/server/difference-api.ts). */
export interface HistoryPageIn {
  /** Oldest first. */
  messages: StoredMessage[];
  reactions: HistoryReactionsIn[];
  receipts: Receipt[];
}

export interface HistoryPort {
  /** Up to 50 messages below `before`, or the newest 50 when it is omitted. */
  history(convId: number, before?: number): Promise<HistoryPageIn>;
}

export interface HistorySyncDeps {
  store: Pick<SyncStorage, 'loadHistoryFrom' | 'saveHistory'>;
  /** The current connection's history client; null while offline. */
  api(): HistoryPort | null;
  /** Only once the page is saved: the window re-reads the conversation. */
  changed(convId: number): void;
  /** F8: the saved page's reactions, for the react path (stored with `reaction_seen_rev = reaction_rev`, so nothing replays). */
  reactions?(convId: number, list: HistoryReactionsIn[]): void;
  log?: { warn(event: string, fields?: object): void };
}

/** `loaded`: rows the page brought. `more`: the server may still hold older ones (history_from is not 0). */
export interface HistoryResult { loaded: number; more: boolean }

export interface HistorySync {
  /** Opening a chat: the newest page when history_from is NULL (none loaded yet), nothing otherwise. */
  open(convId: number): Promise<HistoryResult>;
  /** Scrolling to the top: the page before history_from, or before `before` (the oldest shown) when that is lower. */
  older(convId: number, before?: number): Promise<HistoryResult>;
  /** Back online: the chats opened while the newest page could not be fetched ask again. */
  retry(): Promise<void>;
  /**
   * After a too_far snapshot: the newest page of each listed chat that has no history yet, in the order given and
   * PREFETCH_PARALLEL at a time, so the chat list shows previews and unread counts before a chat is opened.
   */
  prefetch(convIds: readonly number[]): Promise<void>;
}

/** How many prefetch requests run at once: low priority next to catch-up and the chat being read. */
export const PREFETCH_PARALLEL = 2;

/**
 * History paging (spec G7, F8, §11 D2). Pages of 50 come from the server and are saved with their history_from (the
 * oldest server_id loaded, or 0 once a short page shows nothing older is left). History never moves synced_id or pts:
 * those belong to getDifference. One request per conversation at a time.
 */
export function createHistorySync(deps: HistorySyncDeps): HistorySync {
  const inFlight = new Map<number, Promise<HistoryResult>>();
  // Opened while offline (or the request failed): the newest page is still owed.
  const owed = new Set<number>();

  async function fetchPage(convId: number, before: number | undefined): Promise<HistoryResult> {
    const api = deps.api();
    if (!api) {
      if (before === undefined) owed.add(convId);
      return { loaded: 0, more: true };
    }
    let page: HistoryPageIn;
    try {
      page = await api.history(convId, before);
    } catch (err) {
      deps.log?.warn('chat.history_failed', { convId, error: String(err) });
      if (before === undefined) owed.add(convId);
      return { loaded: 0, more: true };
    }
    owed.delete(convId);
    const rows = page.messages.filter((m) => m.convId === convId);
    const oldest = rows.reduce((n, m) => Math.min(n, m.serverId), Number.POSITIVE_INFINITY);
    const short = page.messages.length < HISTORY_PAGE;
    const historyFrom = short || !Number.isFinite(oldest) ? 0 : oldest;
    await deps.store.saveHistory(convId, rows, historyFrom);
    if (page.reactions.length > 0) deps.reactions?.(convId, page.reactions);
    deps.changed(convId);
    return { loaded: rows.length, more: historyFrom !== 0 };
  }

  function once(convId: number, work: () => Promise<HistoryResult>): Promise<HistoryResult> {
    const running = inFlight.get(convId);
    if (running) return running;
    const p = work().finally(() => inFlight.delete(convId));
    inFlight.set(convId, p);
    return p;
  }

  function open(convId: number): Promise<HistoryResult> {
    return once(convId, async () => {
      const from = await deps.store.loadHistoryFrom(convId);
      if (from !== null) return { loaded: 0, more: from !== 0 };
      return fetchPage(convId, undefined);
    });
  }

  return {
    open,
    older(convId, before) {
      return once(convId, async () => {
        const from = await deps.store.loadHistoryFrom(convId);
        if (from === 0) return { loaded: 0, more: false };
        const below = [from, before].filter((n): n is number => n !== null && n !== undefined && n > 0);
        return fetchPage(convId, below.length > 0 ? Math.min(...below) : undefined);
      });
    },
    async retry() {
      const convIds = [...owed];
      owed.clear();
      for (const convId of convIds) await open(convId);
    },
    async prefetch(convIds) {
      const queue = [...convIds];
      const lane = async () => {
        for (let convId = queue.shift(); convId !== undefined; convId = queue.shift()) await open(convId);
      };
      await Promise.all(Array.from({ length: Math.min(PREFETCH_PARALLEL, queue.length) }, lane));
    },
  };
}
