import type { AppliedReact, LogRow } from '@shared/domain/chat-domain';
import { foldLogRows, type StoredReactRow } from '@shared/domain/react-state';
import type { MessageReactRow, MessageRow } from '../indexeddb-schema';

/**
 * The one writer of `messageReacts` (react log, v13): the log rows of a chat are grouped per message and folded into that message's
 * stored rows (`foldLogRows`, in seq order). A row whose seq is not above the message's `reactionRev` was applied before and is skipped,
 * a message not stored here is skipped, and `reactionRev` becomes the seq of the last row applied. The messages run one after another,
 * each read after the previous put, and after every request already placed in the transaction (a barrier request): rows `storeMessages`
 * adds from a callback are in by then. `applied` gets what was kept (with `mismatch` clamped clears); `after` runs last.
 */
export function writeReactLog(
  tx: IDBTransaction, keyRange: typeof IDBKeyRange, me: string, convId: number, rows: readonly LogRow[], play: boolean, cursor: number,
  applied: AppliedReact[], after: () => void = () => undefined,
): void {
  const messages = tx.objectStore('messages');
  const reacts = tx.objectStore('messageReacts');
  const byMsg = new Map<number, LogRow[]>();
  for (const r of rows) byMsg.set(r.msg, [...(byMsg.get(r.msg) ?? []), r]);
  const groups = [...byMsg];
  const fresh = (row: MessageRow): MessageRow => { const { reactStale: _stale, ...rest } = row; return rest; };
  const rowOf = (msg: number, r: StoredReactRow): MessageReactRow =>
    ({ convId, serverId: msg, userId: r.userId, reactKey: r.reactKey, count: r.count, ...(r.reactedAt !== null && { reactedAt: r.reactedAt }) });
  const run = (i: number): void => {
    const group = groups[i];
    if (!group) { after(); return; }
    const [msg, list] = group;
    const request = messages.index('byServer').get([convId, msg]) as IDBRequest<MessageRow | undefined>;
    request.onsuccess = () => {
      const row = request.result;
      const stored = reacts.getAll(keyRange.bound([convId, msg], [convId, msg, []])) as IDBRequest<MessageReactRow[]>;
      stored.onsuccess = () => {
        const before: StoredReactRow[] = stored.result.map((r) => ({ userId: r.userId, reactKey: r.reactKey, count: r.count, reactedAt: r.reactedAt ?? null }));
        if (!row) {
          // Not stored (yet): folded anyway from the chat's cursor (every row up to it is in messageReacts already); who rows are kept
          // in case it turns out to be mine. Never reported: it draws nothing and never animates.
          const unknown = foldLogRows(before, cursor, list, me, true);
          if (unknown.rev > cursor) {
            reacts.delete(keyRange.bound([convId, msg], [convId, msg, []]));
            for (const r of unknown.rows) reacts.put(rowOf(msg, r));
          }
          run(i + 1);
          return;
        }
        const local = row.reactionRev ?? 0;
        const fold = foldLogRows(before, local, list, me, row.sender === me);
        if (fold.rev <= local) {
          // Nothing newer for this message: it is current as far as these rows go, so its stale mark goes.
          if (row.reactStale) messages.put(fresh(row));
          run(i + 1);
          return;
        }
        reacts.delete(keyRange.bound([convId, msg], [convId, msg, []]));
        for (const r of fold.rows) reacts.put(rowOf(msg, r));
        messages.put({ ...fresh(row), reactionRev: fold.rev, reactionPlayedRev: row.reactionPlayedRev ?? 0 } satisfies MessageRow);
        // R5/R6: only an emoji others raised, and only above the seq already played, may play; a clear adds nothing.
        const added = play && fold.rev > (row.reactionPlayedRev ?? 0) ? fold.up : [];
        applied.push({ conv: convId, serverId: msg, rev: fold.rev, added, ...(fold.mismatches > 0 && { mismatch: fold.mismatches }) });
        run(i + 1);
      };
    };
  };
  const barrier = messages.count();
  barrier.onsuccess = () => run(0);
}
