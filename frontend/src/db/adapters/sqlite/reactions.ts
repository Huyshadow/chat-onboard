import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Logger } from '@platform/logger';
import type { ConversationRecord, MemberRecord, MessageFrame, MessageReacts, ReactChange, ReactCount, ReactRecord, ReactSnapshot } from '@shared/domain/chat-domain';
import { aad } from '../crypto/aad';
import { open, seal } from '../crypto/crypto';

interface ConversationRow {
  conv_id: number;
  kind: ConversationRecord['kind'];
  title_enc: Uint8Array | null;
  peer_user: string | null;
  peer_name_enc: Uint8Array | null;
  member_count: number;
  updated_at: number;
}

interface ReactRow {
  react_id: string;
  react_key: string;
  renderer: string;
  static_path: string;
  animation_path: string | null;
  sha256: string;
}

function requireRevision(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid revision');
}

function requireChange(c: ReactChange): void {
  requireRevision(c.rev);
  if (c.kind === 'set' && (!Number.isSafeInteger(c.count) || c.count < 1 || c.reactKey === '')) throw new Error('invalid react count');
}

/** The react_key of a member's "cleared at rev" marker row. */
const CLEARED = '';

export function createReactionStore(db: DatabaseSync, key: Buffer, log: Logger, transaction: <T>(work: () => T) => T) {
  const selectFrame = db.prepare('SELECT frame_id, frame_rev FROM messages WHERE conv_id = ? AND seq = ?');
  const updateFrame = db.prepare('UPDATE messages SET frame_id = ?, frame_rev = ? WHERE conv_id = ? AND seq = ? AND frame_rev < ?');
  const selectReactState = db.prepare('SELECT reaction_rev, reacts_base_rev FROM messages WHERE conv_id = ? AND seq = ?');
  const selectReactRows = db.prepare(
    "SELECT user_id, react_key, count, rev FROM message_reacts WHERE conv_id = ? AND seq = ? AND react_key <> '' ORDER BY user_id, react_key",
  );
  const selectReactRev = db.prepare('SELECT rev FROM message_reacts WHERE conv_id = ? AND seq = ? AND user_id = ? AND react_key = ?');
  const upsertReactRow = db.prepare(
    `INSERT INTO message_reacts (conv_id, seq, user_id, react_key, count, rev) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (conv_id, seq, user_id, react_key) DO UPDATE SET count = excluded.count, rev = excluded.rev`,
  );
  const insertReactRowIfAbsent = db.prepare('INSERT OR IGNORE INTO message_reacts (conv_id, seq, user_id, react_key, count, rev) VALUES (?, ?, ?, ?, ?, ?)');
  const deleteClearedRows = db.prepare("DELETE FROM message_reacts WHERE conv_id = ? AND seq = ? AND user_id = ? AND react_key <> '' AND rev < ?");
  const deleteRowsUpTo = db.prepare('DELETE FROM message_reacts WHERE conv_id = ? AND seq = ? AND rev <= ?');
  const bumpReactionRev = db.prepare('UPDATE messages SET reaction_rev = MAX(reaction_rev, ?) WHERE conv_id = ? AND seq = ?');
  const setBaseRev = db.prepare('UPDATE messages SET reacts_base_rev = ?, reaction_rev = MAX(reaction_rev, ?) WHERE conv_id = ? AND seq = ?');
  const upsertMember = db.prepare(
    'INSERT INTO members (conv_id, user_id, name_enc) VALUES (?, ?, ?) ON CONFLICT (conv_id, user_id) DO UPDATE SET name_enc = excluded.name_enc',
  );
  const selectMembers = db.prepare('SELECT user_id, name_enc FROM members WHERE conv_id = ? ORDER BY user_id');
  const selectCursor = db.prepare('SELECT event_cursor FROM conv_state WHERE conv_id = ?');
  const advanceCursor = db.prepare('UPDATE conv_state SET event_cursor = MAX(event_cursor, ?) WHERE conv_id = ?');
  const upsertConversation = db.prepare(
    `INSERT INTO conversations (conv_id, kind, title_enc, peer_user, peer_name_enc, member_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (conv_id) DO UPDATE SET kind = excluded.kind, title_enc = excluded.title_enc, peer_user = excluded.peer_user,
       peer_name_enc = excluded.peer_name_enc, member_count = excluded.member_count, updated_at = excluded.updated_at`,
  );
  const selectConversations = db.prepare(
    'SELECT conv_id, kind, title_enc, peer_user, peer_name_enc, member_count, updated_at FROM conversations ORDER BY conv_id',
  );
  const upsertReact = db.prepare(
    `INSERT INTO reacts (react_id, react_key, renderer, static_path, animation_path, sha256) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (react_id) DO UPDATE SET react_key = excluded.react_key, renderer = excluded.renderer,
       static_path = excluded.static_path, animation_path = excluded.animation_path, sha256 = excluded.sha256`,
  );
  const selectReacts = db.prepare('SELECT react_id, react_key, renderer, static_path, animation_path, sha256 FROM reacts ORDER BY react_id');

  const sealNullable = (text: string | null, label: string): Uint8Array | null => (text === null ? null : seal(key, text, label));
  const openNullable = (enc: Uint8Array | null, label: string): string | null => (enc === null ? null : open(key, enc, label));

  const revOf = (convId: number, seq: number, userId: string, reactKey: string): number =>
    (selectReactRev.get(convId, seq, userId, reactKey) as { rev: number } | undefined)?.rev ?? 0;

  /** True when stored. Runs inside the caller's transaction. */
  function applyChange(convId: number, c: ReactChange): boolean {
    const state = selectReactState.get(convId, c.seq) as { reaction_rev: number; reacts_base_rev: number } | undefined;
    if (!state || c.rev <= state.reacts_base_rev || c.rev <= revOf(convId, c.seq, c.userId, CLEARED)) return false;
    if (c.kind === 'set') {
      if (c.rev <= revOf(convId, c.seq, c.userId, c.reactKey)) return false;
      upsertReactRow.run(convId, c.seq, c.userId, c.reactKey, c.count, c.rev);
    } else {
      deleteClearedRows.run(convId, c.seq, c.userId, c.rev);
      upsertReactRow.run(convId, c.seq, c.userId, CLEARED, 0, c.rev);
    }
    bumpReactionRev.run(c.rev, convId, c.seq);
    return true;
  }

  return {
    messageReacts(convId: number, seq: number): MessageReacts | null {
      const state = selectReactState.get(convId, seq) as { reaction_rev: number; reacts_base_rev: number } | undefined;
      if (!state) return null;
      const rows = (selectReactRows.all(convId, seq) as unknown as { user_id: string; react_key: string; count: number; rev: number }[])
        .map((r): ReactCount => ({ userId: r.user_id, reactKey: r.react_key, count: r.count, rev: r.rev }));
      return { rows, reactionRev: state.reaction_rev, baseRev: state.reacts_base_rev };
    },

    /** One batch of reaction changes and the cursor after it, in one transaction; a cursor of 0 leaves it alone. */
    applyReactChanges(convId: number, changes: ReactChange[], eventSeq: number): number {
      requireRevision(eventSeq);
      for (const c of changes) requireChange(c);
      return transaction(() => {
        for (const c of changes) applyChange(convId, c);
        if (eventSeq > 0) advanceCursor.run(eventSeq, convId);
        return (selectCursor.get(convId) as { event_cursor: number } | undefined)?.event_cursor ?? 0;
      });
    },

    applyReactSnapshots(convId: number, snapshots: ReactSnapshot[]): void {
      for (const s of snapshots) {
        requireRevision(s.rev);
        for (const r of s.rows) if (!Number.isSafeInteger(r.count) || r.count < 1 || r.reactKey === '') throw new Error('invalid react count');
      }
      transaction(() => {
        for (const s of snapshots) {
          const state = selectReactState.get(convId, s.seq) as { reaction_rev: number; reacts_base_rev: number } | undefined;
          if (!state || s.rev <= state.reacts_base_rev) continue;
          // Rows and markers newer than the set stay: they are changes the set does not include yet.
          deleteRowsUpTo.run(convId, s.seq, s.rev);
          for (const r of s.rows) {
            if (revOf(convId, s.seq, r.userId, CLEARED) > s.rev) continue;
            insertReactRowIfAbsent.run(convId, s.seq, r.userId, r.reactKey, r.count, s.rev);
          }
          setBaseRev.run(s.rev, s.rev, convId, s.seq);
        }
      });
    },

    upsertMembers(convId: number, rows: MemberRecord[]): void {
      transaction(() => {
        for (const r of rows) upsertMember.run(convId, r.userId, seal(key, r.name, aad.memberName(convId, r.userId)));
      });
    },

    members(convId: number): MemberRecord[] {
      const items: MemberRecord[] = [];
      let skipped = 0;
      for (const r of selectMembers.all(convId) as unknown as { user_id: string; name_enc: Uint8Array }[]) {
        try {
          items.push({ userId: r.user_id, name: open(key, r.name_enc, aad.memberName(convId, r.user_id)) });
        } catch {
          skipped += 1;
        }
      }
      if (skipped > 0) log.warn('db.row_unreadable', { table: 'members', convId, skipped });
      return items;
    },

    frame(convId: number, seq: number): MessageFrame | null {
      const row = selectFrame.get(convId, seq) as { frame_id: string | null; frame_rev: number } | undefined;
      return row ? { frameId: row.frame_id, frameRev: row.frame_rev } : null;
    },

    setFrame(convId: number, seq: number, frameId: string | null, frameRev: number): boolean {
      requireRevision(frameRev);
      return Number(updateFrame.run(frameId, frameRev, convId, seq, frameRev).changes) > 0;
    },

    eventCursor(convId: number): number {
      return (selectCursor.get(convId) as { event_cursor: number } | undefined)?.event_cursor ?? 0;
    },

    advanceEventCursor(convId: number, eventSeq: number): number {
      requireRevision(eventSeq);
      return transaction(() => {
        advanceCursor.run(eventSeq, convId);
        return (selectCursor.get(convId) as { event_cursor: number } | undefined)?.event_cursor ?? 0;
      });
    },

    /** One page of frames and the cursor after it, in one transaction (KR3/KR4). */
    applyFrames(convId: number, frames: { seq: number; frameId: string | null; frameRev: number }[], eventSeq: number): number {
      requireRevision(eventSeq);
      for (const f of frames) requireRevision(f.frameRev);
      return transaction(() => {
        for (const f of frames) updateFrame.run(f.frameId, f.frameRev, convId, f.seq, f.frameRev);
        advanceCursor.run(eventSeq, convId);
        return (selectCursor.get(convId) as { event_cursor: number } | undefined)?.event_cursor ?? 0;
      });
    },

    upsertConversations(rows: ConversationRecord[]): void {
      transaction(() => {
        for (const r of rows) {
          const params: SQLInputValue[] = [
            r.convId,
            r.kind,
            sealNullable(r.title, aad.conversationTitle(r.convId)),
            r.peerUser,
            sealNullable(r.peerName, aad.conversationPeerName(r.convId)),
            r.memberCount,
            r.updatedAt,
          ];
          upsertConversation.run(...params);
        }
      });
    },

    conversations(): ConversationRecord[] {
      const items: ConversationRecord[] = [];
      let skipped = 0;
      let first: number | undefined;
      for (const r of selectConversations.all() as unknown as ConversationRow[]) {
        try {
          items.push({
            convId: r.conv_id,
            kind: r.kind,
            title: openNullable(r.title_enc, aad.conversationTitle(r.conv_id)),
            peerUser: r.peer_user,
            peerName: openNullable(r.peer_name_enc, aad.conversationPeerName(r.conv_id)),
            memberCount: r.member_count,
            updatedAt: r.updated_at,
          });
        } catch {
          skipped += 1;
          first ??= r.conv_id;
        }
      }
      if (skipped > 0) log.warn('db.row_unreadable', { table: 'conversations', convId: first, skipped });
      return items;
    },

    upsertReacts(rows: ReactRecord[]): void {
      transaction(() => {
        for (const r of rows) upsertReact.run(r.reactId, r.reactKey, r.renderer, r.staticPath, r.animationPath, r.sha256);
      });
    },

    reacts(): ReactRecord[] {
      return (selectReacts.all() as unknown as ReactRow[]).map((r) => ({
        reactId: r.react_id,
        reactKey: r.react_key,
        renderer: r.renderer,
        staticPath: r.static_path,
        animationPath: r.animation_path,
        sha256: r.sha256,
      }));
    },
  };
}

export type SqliteReactionStore = ReturnType<typeof createReactionStore>;
