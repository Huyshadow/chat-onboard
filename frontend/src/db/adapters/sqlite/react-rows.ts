import type { DatabaseSync } from 'node:sqlite';
import { newestWho, packReactRows, unpackReactRows, type PackedReacts, type StoredReactRow } from '@shared/domain/react-state';

/** The columns of one `message_reacts` row (v14): JSON text of the parts of `PackedReacts`. */
export interface PackedColumns {
  reacts: string;
  reacted_at: string | null;
}

/** A stored row as `PackedReacts` (a row that does not parse is read as no reactions, like a missing one). */
export function parsePacked(c: PackedColumns): PackedReacts | null {
  try {
    const reacts = JSON.parse(c.reacts) as PackedReacts['reacts'];
    if (typeof reacts !== 'object' || reacts === null) return null;
    return { reacts, reactedAt: c.reacted_at === null ? null : (JSON.parse(c.reacted_at) as PackedReacts['reactedAt']) };
  } catch {
    return null;
  }
}

/** The stored rows of a packed row (the shape `foldLogRows` and the chat view take); none for no row. */
export const rowsOf = (c: PackedColumns | undefined): StoredReactRow[] => {
  const packed = c ? parsePacked(c) : null;
  return packed ? unpackReactRows(packed) : [];
};

interface PointerRow {
  server_id: number;
  user_id: string;
  react_key: string;
  reacted_at: number;
}

/**
 * The one reader and writer of `message_reacts` (v14, one row per reacted message) and of `conv_last_react` (the chat list's "X reacted"
 * line: the newest timed `who` entry on a non-recalled stored message of mine in the chat). It opens no transaction: every caller
 * already runs inside one, so the row and the pointer change together.
 */
export function createReactRows(db: DatabaseSync, me: string) {
  const selectRow = db.prepare('SELECT reacts, reacted_at FROM message_reacts WHERE conv_id = ? AND server_id = ?');
  const upsertRow = db.prepare(
    `INSERT INTO message_reacts (conv_id, server_id, reacts, reacted_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (conv_id, server_id) DO UPDATE SET reacts = excluded.reacts, reacted_at = excluded.reacted_at`,
  );
  const deleteRow = db.prepare('DELETE FROM message_reacts WHERE conv_id = ? AND server_id = ?');
  const deleteChatRows = db.prepare('DELETE FROM message_reacts WHERE conv_id = ?');
  const selectPointer = db.prepare('SELECT server_id, user_id, react_key, reacted_at FROM conv_last_react WHERE conv_id = ?');
  const upsertPointer = db.prepare(
    `INSERT INTO conv_last_react (conv_id, server_id, user_id, react_key, reacted_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (conv_id) DO UPDATE SET server_id = excluded.server_id, user_id = excluded.user_id, react_key = excluded.react_key, reacted_at = excluded.reacted_at`,
  );
  const deletePointer = db.prepare('DELETE FROM conv_last_react WHERE conv_id = ?');
  const selectMineWithWho = db.prepare(
    `SELECT r.server_id, r.reacts, r.reacted_at FROM message_reacts r JOIN messages s ON s.conv_id = r.conv_id AND s.server_id = r.server_id
     WHERE r.conv_id = ? AND r.reacted_at IS NOT NULL AND s.sender = ? AND s.recalled = 0 ORDER BY r.server_id`,
  );

  const read = (convId: number, serverId: number): PackedReacts | null => {
    const c = selectRow.get(convId, serverId) as PackedColumns | undefined;
    return c ? parsePacked(c) : null;
  };

  /** The newest timed entry by someone else over the stored, non-recalled messages of mine in the chat; the pointer goes when there is none. */
  function recompute(convId: number): void {
    let best: { serverId: number; at: number; by: string; emoji: string } | null = null;
    for (const r of selectMineWithWho.all(convId, me) as unknown as (PackedColumns & { server_id: number })[]) {
      const w = newestWho(parsePacked(r), me);
      if (w && (best === null || w.at > best.at)) best = { serverId: r.server_id, ...w };
    }
    if (best) upsertPointer.run(convId, best.serverId, best.by, best.emoji, best.at);
    else deletePointer.run(convId);
  }

  return {
    /** The stored rows of one message (none when it has no reactions). */
    rows(convId: number, serverId: number): StoredReactRow[] {
      return rowsOf(selectRow.get(convId, serverId) as PackedColumns | undefined);
    },

    /** Replaces the message's rows (a row with no reactions left is deleted). Does not touch the pointer. */
    write(convId: number, serverId: number, rows: readonly StoredReactRow[]): PackedReacts | null {
      const packed = packReactRows(rows);
      if (packed === null) deleteRow.run(convId, serverId);
      else upsertRow.run(convId, serverId, JSON.stringify(packed.reacts), packed.reactedAt && JSON.stringify(packed.reactedAt));
      return packed;
    },

    /**
     * The message is stored and mine: its `who` entries may move the chat's pointer. A newer entry takes over; when the pointer is
     * on this message and its entry is gone or changed, the chat is recomputed.
     */
    follow(convId: number, serverId: number, packed: PackedReacts | null = read(convId, serverId)): void {
      const next = newestWho(packed, me);
      const held = selectPointer.get(convId) as PointerRow | undefined;
      if (next && (!held || next.at > held.reacted_at)) upsertPointer.run(convId, serverId, next.by, next.emoji, next.at);
      else if (held && held.server_id === serverId && !(next && next.at === held.reacted_at && next.by === held.user_id && next.emoji === held.react_key)) recompute(convId);
    },

    /** The pointer of a chat from its stored rows (the upgrade, and after a change the fold cannot place). */
    rebuild: recompute,

    /** A message of mine was recalled: when the pointer is on it, the chat is recomputed. */
    recalled(convId: number, serverId: number): void {
      const held = selectPointer.get(convId) as PointerRow | undefined;
      if (held && held.server_id === serverId) recompute(convId);
    },

    /** A chat's reactions and pointer go (too_far). */
    dropChat(convId: number): void {
      deleteChatRows.run(convId);
      deletePointer.run(convId);
    },
  };
}
