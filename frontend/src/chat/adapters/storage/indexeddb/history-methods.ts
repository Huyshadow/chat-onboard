import { CHAT_PAGE } from '@shared/limits';
import type { HistoryPage } from '@chat/application/sync/history';
import type { ConvHead, MessageReacts } from '@shared/domain/chat-domain';
import { reactViewRows, unpackReactRows } from '@shared/domain/react-state';
import type { AccountRow, ConvRow, ConvStateRow, MessageReactRow, MessageRow } from '../indexeddb-schema';
import type { IndexedDbStore } from '../indexeddb-store';
import type { StoreContext } from './context';
import { followRecall } from './conv-last-react';
import { storedOf, storeMessages } from './message-rows';
import { putConvRow, putCounted, putReceipt } from './unread';

/** The synced side: reading a page of history, applying a difference page, saving history and the cache wipe. */
export function historyMethods(ctx: StoreContext): Pick<IndexedDbStore, 'readHistory' | 'applyUpdates' | 'loadHistoryFrom' | 'saveHistory' | 'unreadCounts' | 'clearCacheKeepUnsent'> {
  const { db, keyRange, account, state, read, writeTx, scopeOf, writeQueue } = ctx;

  /** The page's stored rows as the view draws them: per emoji the rows add up to the total (aggregate, mine, who, remainder). */
  function pageReacts(messages: MessageRow[], rows: MessageReactRow[]): Map<number, MessageReacts> {
    const stored = new Map<number, MessageReactRow>();
    for (const r of rows) stored.set(r.serverId, r);
    const out = new Map<number, MessageReacts>();
    for (const row of messages) {
      const record = stored.get(row.serverId!);
      const list = record ? unpackReactRows(record) : [];
      // A state that was cleared has no rows but still has its rev (the Page's +1 overlay is measured against it, D1).
      if (list.length === 0 && (row.reactionRev ?? 0) === 0) continue;
      out.set(row.serverId!, { rows: reactViewRows(list), reactionRev: row.reactionRev ?? 0, playedRev: row.reactionPlayedRev ?? 0 });
    }
    return out;
  }

  function readPage(convId: number, req: { beforeSeq?: number; limit: number }): Promise<HistoryPage> {
    const empty: HistoryPage = { messages: [], hasMore: false };
    const limit = Math.min(req.limit, CHAT_PAGE);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['convs', 'messages', 'messageReacts'], 'readonly');
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
      const convRequest = tx.objectStore('convs').get(convId) as IDBRequest<ConvRow | undefined>;
      convRequest.onsuccess = () => {
        const conv = convRequest.result;
        if (!conv) { resolve(empty); return; }
        const top = Math.min(conv.cursor, (req.beforeSeq ?? Number.POSITIVE_INFINITY) - 1);
        if (top < 1 || limit < 1) { resolve(empty); return; }
        const rows: MessageRow[] = [];
        const cursorRequest = tx.objectStore('messages').index('byServer').openCursor(keyRange.bound([convId, 1], [convId, top]), 'prev');
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor && rows.length < limit + 1) {
            rows.push(cursor.value as MessageRow);
            cursor.continue();
            return;
          }
          const messages = rows.slice(0, limit).reverse();
          const hasMore = rows.length > limit;
          if (messages.length === 0) { resolve({ messages: [], hasMore }); return; }
          // The page's stored reactions in one range, like the desktop's history query (multi-react).
          const range = keyRange.bound([convId, messages[0]!.serverId], [convId, messages.at(-1)!.serverId]);
          const reactRequest = tx.objectStore('messageReacts').getAll(range) as IDBRequest<MessageReactRow[]>;
          reactRequest.onsuccess = () => resolve({ messages: messages.map(storedOf), hasMore, reacts: pageReacts(messages, reactRequest.result) });
        };
      };
    });
  }

  return {
    readHistory: readPage,
    async applyUpdates(page) {
      await writeQueue.flush().catch(() => undefined);
      await writeTx(['messages', 'messageReacts', 'convLastReact', 'accountStore', 'convState', 'convs', 'convReceipts'], (tx) => {
        // Messages, synced_id, pts, the view and unread are one transaction: if any request throws or fails, none is kept.
        // Requests run in the order they are placed; the view rows (and their unread counts) are placed last.
        const messages = tx.objectStore('messages');
        const states = tx.objectStore('convState');
        const touched = new Set<number>();
        // too_far (D2): a conversation whose head moved past my synced_id loses its sent rows and their reactions. A
        // snapshot page carries no messages, so nothing added below can be deleted here.
        const heads = new Map<number, ConvHead>();
        const cleared = new Set<number>();
        if (page.snapshot) {
          for (const h of page.heads ?? []) {
            heads.set(h.convId, h);
            touched.add(h.convId);
            const request = states.get(h.convId) as IDBRequest<ConvStateRow | undefined>;
            request.onsuccess = () => {
              const row = request.result;
              const synced = row?.syncedId ?? 0;
              if (h.lastServerId <= synced) return;
              cleared.add(h.convId);
              // Only sent rows are in byServer: my unsent rows of this chat stay (D2).
              const sent = messages.index('byServer').openCursor(keyRange.bound([h.convId], [h.convId, []]));
              sent.onsuccess = () => {
                const cursor = sent.result;
                if (!cursor) return;
                cursor.delete();
                cursor.continue();
              };
              tx.objectStore('messageReacts').delete(keyRange.bound([h.convId], [h.convId, []]));
              tx.objectStore('convLastReact').delete(h.convId);
              // The messages are gone, so the react cursor goes back to the start of the log too.
              states.put({ ...row, convId: h.convId, syncedId: h.lastServerId, historyFrom: null, reactLastSeq: 0 } satisfies ConvStateRow);
            };
            putReceipt(scopeOf(tx), { convId: h.convId, userId: account.userId, deliveredId: h.readId, readId: h.readId, readAt: null }, () => undefined);
          }
        }
        storeMessages(tx, keyRange, page.messages, account);
        const tops = new Map<number, number>();
        for (const m of page.messages) {
          tops.set(m.convId, Math.max(tops.get(m.convId) ?? 0, m.serverId));
          touched.add(m.convId);
        }
        // A READ of mine from my other device: my own receipts row (the unread recount below sees it).
        const scope = scopeOf(tx);
        for (const [convId, readId] of page.readIds ?? []) {
          touched.add(convId);
          if (readId > 0) putReceipt(scope, { convId, userId: account.userId, deliveredId: readId, readId, readAt: null }, () => undefined);
        }
        // G5: a recalled message keeps its row, without its body and attachment, and is no longer unread.
        for (const { convId, serverId } of page.recalls ?? []) {
          touched.add(convId);
          const request = messages.index('byServer').get([convId, serverId]) as IDBRequest<MessageRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            if (!row) return;
            const { attachment: _attachment, ...rest } = row;
            messages.put({ ...rest, body: '', recalled: true } satisfies MessageRow);
            followRecall(tx, keyRange, account.userId, convId, serverId);
          };
        }
        for (const [convId, syncedId] of page.syncedIds) {
          const request = states.get(convId) as IDBRequest<ConvStateRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            states.put({ ...row, convId, syncedId: Math.max(row?.syncedId ?? 0, syncedId), historyFrom: row?.historyFrom ?? null } satisfies ConvStateRow);
          };
        }
        const accounts = tx.objectStore('accountStore');
        const request = accounts.get(account.userId) as IDBRequest<AccountRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          accounts.put({ userId: account.userId, deviceId: row?.deviceId ?? account.deviceId, pts: page.snapshot ? page.pts : Math.max(row?.pts ?? 0, page.pts), serverOffset: row?.serverOffset ?? 0 } satisfies AccountRow);
        };
        // The view head, my read id and unread (G6: recounted with every apply), once the
        // reads above are written: they are made from callbacks, after every request placed before them.
        const finish = () => {
          // The view head, my read id and unread (G6: recounted with every apply), after everything above.
          const convs = tx.objectStore('convs');
          for (const convId of touched) {
            const existing = convs.get(convId) as IDBRequest<ConvRow | undefined>;
            existing.onsuccess = () => {
              const old = existing.result;
              const h = heads.get(convId);
              const top = tops.get(convId) ?? 0;
              const head = cleared.has(convId) ? h!.lastServerId : Math.max(old?.cursor ?? 0, top);
              const next: ConvRow = {
                convId,
                cursor: head,
                lastSeq: cleared.has(convId) ? head : Math.max(old?.lastSeq ?? 0, top),
              };
              putCounted(convs, scope, next, old, true);
            };
          }
        };
        // After every request placed above (a barrier request), so rows `storeMessages` adds from a callback are in.
        const barrier = tx.objectStore('messages').count();
        barrier.onsuccess = () => finish();
        return () => undefined;
      });
    },
    async loadHistoryFrom(convId) {
      return (await read('convState', (st) => st.get(convId) as IDBRequest<ConvStateRow | undefined>))?.historyFrom ?? null;
    },
    async saveHistory(convId, page, historyFrom) {
      const rows = page.filter((m) => m.convId === convId);
      await writeTx(['messages', 'messageReacts', 'convLastReact', 'convState', 'convs', 'convReceipts'], (tx) => {
        // G7: rows, history_from, the view head and unread; never synced_id or pts.
        const messages = tx.objectStore('messages');
        storeMessages(tx, keyRange, rows, account);
        // G5: a row the server already recalled. A new one was added marked; a stored one loses its body now. Placed
        // before the conv row, so the unread count below sees it.
        for (const m of rows) {
          if (!m.recalled) continue;
          const request = messages.index('byServer').get([convId, m.serverId]) as IDBRequest<MessageRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            if (!row || row.recalled) return;
            const { attachment: _attachment, ...rest } = row;
            messages.put({ ...rest, body: '', recalled: true } satisfies MessageRow);
            followRecall(tx, keyRange, account.userId, convId, m.serverId);
          };
        }
        const states = tx.objectStore('convState');
        const request = states.get(convId) as IDBRequest<ConvStateRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          const from = row?.historyFrom ?? null;
          states.put({ ...row, convId, syncedId: row?.syncedId ?? 0, historyFrom: from === null ? historyFrom : Math.min(from, historyFrom) } satisfies ConvStateRow);
        };
        const top = rows.reduce((n, m) => Math.max(n, m.serverId), 0);
        // After every request placed above (a barrier request): the rows added from callbacks are in, and the unread count sees them.
        const barrier = messages.count();
        barrier.onsuccess = () => {
          putConvRow(tx.objectStore('convs'), scopeOf(tx), { convId, cursor: top, lastSeq: top, readSeq: 0 }, true);
        };
        return () => undefined;
      });
    },
    async unreadCounts() {
      const rows = await read('convs', (st) => st.getAll() as IDBRequest<ConvRow[]>);
      return new Map(rows.map((r) => [r.convId, r.unread ?? 0]));
    },
    async clearCacheKeepUnsent() {
      await writeTx(['messages', 'messageReacts', 'convLastReact', 'convs', 'convState', 'convReceipts'], (tx) => {
        for (const name of ['messageReacts', 'convLastReact', 'convs', 'convState', 'convReceipts']) tx.objectStore(name).clear();
        // F9: every sent row goes (they are the ones in byServer); my unsent rows, meta, members, conversations and the
        // account row stay.
        const sent = tx.objectStore('messages').index('byServer').openCursor();
        sent.onsuccess = () => {
          const cursor = sent.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
        return () => { state.current = { ...state.current, convs: new Map() }; };
      });
    },
  };
}
