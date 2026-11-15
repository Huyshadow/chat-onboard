import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Logger } from '@platform/logger';
import type { ConversationRecord, MessageFrame, ReactRecord } from '@shared/domain/chat-domain';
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

export function createReactionStore(db: DatabaseSync, key: Buffer, log: Logger, transaction: <T>(work: () => T) => T) {
  const selectFrame = db.prepare('SELECT frame_id, frame_rev FROM messages WHERE conv_id = ? AND seq = ?');
  const updateFrame = db.prepare('UPDATE messages SET frame_id = ?, frame_rev = ? WHERE conv_id = ? AND seq = ? AND frame_rev < ?');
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

  return {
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
