import type { AppliedReact, LogRow } from '@shared/domain/chat-domain';
import { foldLogRows, packReactRows, unpackReactRows, type StoredReactRow } from '@shared/domain/react-state';
import type { MessageReactRow, MessageRow } from '../indexeddb-schema';
import { followFold } from './conv-last-react';

/**
 * The one writer of `messageReacts` (react log, v13): the log rows of a chat are grouped per message and folded into that message's
 * stored record (`foldLogRows`, in seq order; one record per message since v12). A row whose seq is not above the message's `reactionRev`
 * was applied before and is skipped, a message not stored here is skipped, and `reactionRev` becomes the seq of the last row applied.
 * After a stored message of mine the chat's `convLastReact` follows (`followFold`). The messages run one after another, each read after
 * the previous put, and after every request already placed in the transaction (a barrier request): rows `storeMessages` adds from a
 * callback are in by then. `applied` gets what was kept (with `mismatch` clamped clears); `after` runs last.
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
  /** The folded rows of one message as its single record (deleted when none is left). */
  const write = (msg: number, rows: StoredReactRow[]): MessageReactRow | null => {
    const packed = packReactRows(rows);
    if (packed) reacts.put({ convId, serverId: msg, ...packed } satisfies MessageReactRow);
    else reacts.delete([convId, msg]);
    return packed && { convId, serverId: msg, ...packed };
  };
  const run = (i: number): void => {
    const group = groups[i];
    if (!group) { after(); return; }
    const [msg, list] = group;
    const request = messages.index('byServer').get([convId, msg]) as IDBRequest<MessageRow | undefined>;
    request.onsuccess = () => {
      const row = request.result;
      const stored = reacts.get([convId, msg]) as IDBRequest<MessageReactRow | undefined>;
      stored.onsuccess = () => {
        const before = stored.result ? unpackReactRows(stored.result) : [];
        if (!row) {
          // Not stored (yet): folded anyway from the chat's cursor (every row up to it is in messageReacts already); who rows are kept
          // in case it turns out to be mine. Never reported: it draws nothing and never animates.
          const unknown = foldLogRows(before, cursor, list, me);
          if (unknown.rev > cursor) write(msg, unknown.rows);
          run(i + 1);
          return;
        }
        const local = row.reactionRev ?? 0;
        const fold = foldLogRows(before, local, list, me, row.sender);
        if (fold.rev <= local) {
          // Nothing newer for this message: it is current as far as these rows go, so its stale mark goes.
          if (row.reactStale) messages.put(fresh(row));
          run(i + 1);
          return;
        }
        const record = write(msg, fold.rows);
        messages.put({ ...fresh(row), reactionRev: fold.rev, reactionPlayedRev: row.reactionPlayedRev ?? 0 } satisfies MessageRow);
        // R5/R6: only an emoji raised elsewhere that this pill animates (fold.up), and only above the seq already played; a clear adds nothing.
        const added = play && fold.rev > (row.reactionPlayedRev ?? 0) ? fold.up : [];
        applied.push({ conv: convId, serverId: msg, rev: fold.rev, added, ...(fold.mismatches > 0 && { mismatch: fold.mismatches }), ...(fold.cleared && { cleared: true as const }) });
        // A recalled message never counts for the chat list's line.
        if (row.sender === me && !row.recalled) followFold(tx, keyRange, me, convId, msg, record, () => run(i + 1));
        else run(i + 1);
      };
    };
  };
  const barrier = messages.count();
  barrier.onsuccess = () => run(0);
}
