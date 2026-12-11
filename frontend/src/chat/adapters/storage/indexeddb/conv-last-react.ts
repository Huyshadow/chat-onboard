import { newestWho } from '@shared/domain/react-state';
import type { ConvLastReactRow, MessageReactRow, MessageRow } from '../indexeddb-schema';

/**
 * The chat list's "X reacted" line (v12 `convLastReact`): per chat the newest timed `who` entry on a stored, not recalled message of mine.
 * Kept by the transactions that write the reactions or recall a message, so a read is one getAll. A message not stored never counts.
 * Every function places its requests in the caller's transaction and calls `next` once they are placed (the caller continues after it).
 */

/** A stored message of mine just got its reactions written (`packed` null: its record is gone): the pointer follows. */
export function followFold(tx: IDBTransaction, keyRange: typeof IDBKeyRange, me: string, convId: number, msg: number, packed: Pick<MessageReactRow, 'reacts' | 'reactedAt'> | null, next: () => void): void {
  const last = tx.objectStore('convLastReact');
  const w = newestWho(packed, me);
  const get = last.get(convId) as IDBRequest<ConvLastReactRow | undefined>;
  get.onsuccess = () => {
    const p = get.result;
    if (w && (!p || w.at > p.at)) { last.put({ convId, serverId: msg, ...w } satisfies ConvLastReactRow); next(); return; }
    // The pointer's own entry is gone or changed: look again at the whole chat.
    if (p && p.serverId === msg && !(w && w.at === p.at && w.by === p.by && w.emoji === p.emoji)) { recompute(tx, keyRange, me, convId, next); return; }
    next();
  };
}

/** A message of the chat was recalled (its row already written in `tx`): when the pointer is on it, the chat is looked at again. */
export function followRecall(tx: IDBTransaction, keyRange: typeof IDBKeyRange, me: string, convId: number, msg: number, next: () => void = () => undefined): void {
  const get = tx.objectStore('convLastReact').get(convId) as IDBRequest<ConvLastReactRow | undefined>;
  get.onsuccess = () => {
    if (get.result?.serverId === msg) recompute(tx, keyRange, me, convId, next);
    else next();
  };
}

/** A message was just stored (its reactions seeded): when it is mine and not recalled, its newest entry may become the pointer. */
export function followStored(tx: IDBTransaction, keyRange: typeof IDBKeyRange, me: string, convId: number, msg: number, next: () => void = () => undefined): void {
  const row = tx.objectStore('messages').index('byServer').get([convId, msg]) as IDBRequest<MessageRow | undefined>;
  row.onsuccess = () => {
    if (row.result?.sender !== me || row.result.recalled) { next(); return; }
    const record = tx.objectStore('messageReacts').get([convId, msg]) as IDBRequest<MessageReactRow | undefined>;
    record.onsuccess = () => followFold(tx, keyRange, me, convId, msg, record.result ?? null, next);
  };
}

/** The chat's pointer from scratch: the newest `who` entry among the reacted messages that are mine and not recalled (deleted when none). */
export function recompute(tx: IDBTransaction, keyRange: typeof IDBKeyRange, me: string, convId: number, next: () => void): void {
  const last = tx.objectStore('convLastReact');
  const records = tx.objectStore('messageReacts').getAll(keyRange.bound([convId], [convId, []])) as IDBRequest<MessageReactRow[]>;
  records.onsuccess = () => {
    const found = records.result.flatMap((r) => { const w = newestWho(r, me); return w ? [{ serverId: r.serverId, w }] : []; }).sort((a, b) => b.w.at - a.w.at);
    const pick = (i: number): void => {
      const c = found[i];
      if (!c) { last.delete(convId); next(); return; }
      const m = tx.objectStore('messages').index('byServer').get([convId, c.serverId]) as IDBRequest<MessageRow | undefined>;
      m.onsuccess = () => {
        if (m.result?.sender === me && !m.result.recalled) { last.put({ convId, serverId: c.serverId, ...c.w } satisfies ConvLastReactRow); next(); } else pick(i + 1);
      };
    };
    pick(0);
  };
}
