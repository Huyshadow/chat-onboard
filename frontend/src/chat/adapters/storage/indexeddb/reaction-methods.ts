import type { ReactLast } from '@shared/domain/chat-view';
import type { AppliedReact, MessageReacts } from '@shared/domain/chat-domain';
import { checkLogRow, type StoredReactRow } from '@shared/domain/react-state';
import { done, withoutSynced, type ConvRow, type ConvStateRow, type MessageReactRow, type MessageRow } from '../indexeddb-schema';
import type { IndexedDbStore } from '../indexeddb-store';
import type { StoreContext } from './context';
import { writeReactLog } from './react-log';

/** A chat is due for the scheduled reaction sync when its last one is older than this (spec §6). */
const REACT_SYNC_DUE_MS = 24 * 60 * 60 * 1000;

function requireRevision(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid revision');
}

/** The reaction side of the message rows: the stored rows and revisions, the log fold, the stale marks and the scheduled sync. */
export function reactionMethods(ctx: StoreContext): Pick<IndexedDbStore, 'messageReacts' | 'markReactionPlayed' | 'applyReactLog' | 'reactLastSeq' | 'markReactResync' | 'reactStates' | 'markReactStale' | 'staleReacts' | 'dueReactChats' | 'knownRevs' | 'reactLatest'> {
  const { db, keyRange, account, read, writeTx, reactRange } = ctx;
  return {
    async messageReacts(convId, seq): Promise<MessageReacts | null> {
      const [row, rows] = await new Promise<[MessageRow | undefined, MessageReactRow[]]>((resolve, reject) => {
        const tx = db.transaction(['messages', 'messageReacts'], 'readonly');
        tx.onerror = () => reject(tx.error);
        const m = tx.objectStore('messages').index('byServer').get([convId, seq]) as IDBRequest<MessageRow | undefined>;
        const r = tx.objectStore('messageReacts').getAll(reactRange(convId, seq)) as IDBRequest<MessageReactRow[]>;
        tx.oncomplete = () => resolve([m.result, r.result]);
      });
      if (!row) return null;
      return {
        rows: rows.map(({ userId, reactKey, count }) => ({ userId, reactKey, count })).sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : a.reactKey < b.reactKey ? -1 : a.reactKey > b.reactKey ? 1 : 0)),
        reactionRev: row.reactionRev ?? 0,
        playedRev: row.reactionPlayedRev ?? 0,
      };
    },
    async markReactionPlayed(convId, seq, rev) {
      requireRevision(rev);
      await writeTx(['messages'], (tx) => {
        const messages = tx.objectStore('messages');
        const request = messages.index('byServer').get([convId, seq]) as IDBRequest<MessageRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          if (row && rev > (row.reactionPlayedRev ?? 0)) messages.put({ ...row, reactionPlayedRev: rev } satisfies MessageRow);
        };
        return () => undefined;
      });
    },
    async applyReactLog(convId, rows, lastSeq, opts = {}) {
      for (const r of rows) checkLogRow(r);
      if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) throw new Error('invalid last seq');
      if (opts.syncedAt !== undefined && !Number.isFinite(opts.syncedAt)) throw new Error('invalid synced_at');
      const applied: AppliedReact[] = [];
      await writeTx(['messages', 'messageReacts', 'convState'], (tx) => {
        // The rows, `reactionRev` of their messages and the chat's cursor are one transaction: if any request fails none is kept.
        const states = tx.objectStore('convState');
        const first = states.get(convId) as IDBRequest<ConvStateRow | undefined>;
        first.onsuccess = () => writeReactLog(tx, keyRange, account.userId, convId, rows, opts.play ?? false, first.result?.reactLastSeq ?? 0, applied, () => {
          const request = states.get(convId) as IDBRequest<ConvStateRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            const next: ConvStateRow = { convId, historyFrom: null, ...withoutSynced(row), reactLastSeq: Math.max(row?.reactLastSeq ?? 0, lastSeq) };
            if (opts.syncedAt !== undefined) next.lastReactSyncAt = Math.max(row?.lastReactSyncAt ?? 0, opts.syncedAt);
            states.put(next);
          };
        });
        return () => undefined;
      });
      return applied;
    },
    async reactLastSeq(convId) {
      return (await read('convState', (st) => st.get(convId) as IDBRequest<ConvStateRow | undefined>))?.reactLastSeq ?? 0;
    },
    async markReactResync(convId, logStartSeq) {
      if (!Number.isSafeInteger(logStartSeq) || logStartSeq < 0) throw new Error('invalid log start');
      await writeTx(['messages', 'convState'], (tx) => {
        const messages = tx.objectStore('messages');
        // Every sent message of the chat becomes stale (1).
        const sent = messages.index('byServer').openCursor(keyRange.bound([convId, 0], [convId, []]));
        sent.onsuccess = () => {
          const cursor = sent.result;
          if (!cursor) return;
          const row = cursor.value as MessageRow;
          if (!row.reactStale) cursor.update({ ...row, reactStale: 1 } satisfies MessageRow);
          cursor.continue();
        };
        const states = tx.objectStore('convState');
        const request = states.get(convId) as IDBRequest<ConvStateRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          states.put({ convId, historyFrom: null, ...withoutSynced(row), reactLastSeq: Math.max(0, logStartSeq - 1) } satisfies ConvStateRow);
        };
        return () => undefined;
      });
    },
    async reactStates(convId, serverIds) {
      const tx = db.transaction(['messages', 'messageReacts'], 'readonly');
      const messages = tx.objectStore('messages');
      const reacts = tx.objectStore('messageReacts');
      const found = await Promise.all(serverIds.map(async (id) => {
        const [row, rows] = await Promise.all([
          done(messages.index('byServer').get([convId, id]) as IDBRequest<MessageRow | undefined>),
          done(reacts.getAll(reactRange(convId, id)) as IDBRequest<MessageReactRow[]>),
        ]);
        if (!row) return null;
        return {
          msg: id, rev: row.reactionRev ?? 0, mine: row.sender === account.userId,
          rows: rows.map((r): StoredReactRow => ({ userId: r.userId, reactKey: r.reactKey, count: r.count, reactedAt: r.reactedAt ?? null })),
        };
      }));
      return found.filter((f) => f !== null);
    },
    async markReactStale(convId, serverIds) {
      await writeTx(['messages'], (tx) => {
        const messages = tx.objectStore('messages');
        for (const id of serverIds) {
          const request = messages.index('byServer').get([convId, id]) as IDBRequest<MessageRow | undefined>;
          request.onsuccess = () => {
            const row = request.result;
            if (row && !row.reactStale) messages.put({ ...row, reactStale: 1 } satisfies MessageRow);
          };
        }
        return () => undefined;
      });
    },
    async staleReacts(convId) {
      const rows = await read('messages', (st) => st.index('byReactStale').getAll(keyRange.bound([convId, 1], [convId, 2])) as IDBRequest<MessageRow[]>);
      return rows.filter((r) => r.serverId !== undefined).map((r) => ({ serverId: r.serverId!, rev: r.reactionRev ?? 0 })).sort((a, b) => a.serverId - b.serverId);
    },
    async dueReactChats(now, limit) {
      const tx = db.transaction(['convs', 'convState'], 'readonly');
      const states = await done(tx.objectStore('convState').getAll() as IDBRequest<ConvStateRow[]>);
      const convs = await done(tx.objectStore('convs').getAll() as IDBRequest<ConvRow[]>);
      const last = new Map<number, number | null>();
      for (const c of convs) last.set(c.convId, null);
      for (const st of states) last.set(st.convId, st.lastReactSyncAt ?? null);
      return [...last].filter(([, at]) => at === null || at < now - REACT_SYNC_DUE_MS)
        .sort(([ca, a], [cb, b]) => (a === null ? (b === null ? 0 : -1) : b === null ? 1 : a - b) || ca - cb)
        .slice(0, limit).map(([conv, lastReactSyncAt]) => ({ conv, lastReactSyncAt }));
    },
    async knownRevs(convId, serverIds) {
      const rows = await read('messages', (st) => st.index('byServer').getAll(keyRange.bound([convId, 0], [convId, []])) as IDBRequest<MessageRow[]>);
      const wanted = new Set(serverIds);
      return rows.filter((r) => r.serverId !== undefined && wanted.has(r.serverId)).map((r) => ({ msg: r.serverId!, rev: r.reactionRev ?? 0 }));
    },
    async reactLatest() {
      return new Promise<Map<number, ReactLast>>((resolve, reject) => {
        const tx = db.transaction(['messages', 'messageReacts'], 'readonly');
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
        const latest = new Map<number, ReactLast>();
        const all = tx.objectStore('messageReacts').getAll() as IDBRequest<MessageReactRow[]>;
        all.onsuccess = () => {
          // Only the `who` rows of my own messages carry a time; newest first, so the first one that still counts wins its chat.
          const rows = all.result.filter((r) => r.reactedAt !== undefined && r.userId !== '' && r.userId !== account.userId).sort((a, b) => b.reactedAt! - a.reactedAt!);
          const next = (i: number): void => {
            const r = rows[i];
            if (!r) { resolve(latest); return; }
            if (latest.has(r.convId)) { next(i + 1); return; }
            const m = tx.objectStore('messages').index('byServer').get([r.convId, r.serverId]) as IDBRequest<MessageRow | undefined>;
            m.onsuccess = () => {
              if (m.result?.sender === account.userId && !m.result.recalled) latest.set(r.convId, { at: r.reactedAt!, by: r.userId, emoji: r.reactKey });
              next(i + 1);
            };
          };
          next(0);
        };
      });
    },
  };
}
