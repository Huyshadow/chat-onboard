import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Logger } from '@platform/logger';
import type { AppliedReact, ConversationRecord, LogRow, MemberRecord, MessageReacts, ReactCount, ReactRecord, ReactUploadRecord } from '@shared/domain/chat-domain';
import { checkLogRow, foldLogRows, type StoredReactRow } from '@shared/domain/react-state';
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
  react_key: string;
  react_id: string;
  name: string;
  owner_id: string | null;
  rev: number;
  deleted: number;
  renderer: string;
  static_path: string | null;
  animation_path: string | null;
  sha256: string;
}

const REACT_COLUMNS = 'react_key, react_id, name, owner_id, rev, deleted, renderer, static_path, animation_path, sha256';

const reactOf = (r: ReactRow): ReactRecord => ({
  reactKey: r.react_key,
  reactId: r.react_id,
  name: r.name,
  ownerId: r.owner_id,
  rev: r.rev,
  deleted: r.deleted === 1,
  renderer: r.renderer,
  staticPath: r.static_path,
  animationPath: r.animation_path,
  sha256: r.sha256,
});

/** `file_meta` key of the catalogue cursor (the `ids` table is gone since v8): GET /reacts?since_rev= continues from it. */
const REACTS_REV = 'reacts_rev';

function requireRevision(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid revision');
}

/**
 * The one writer of `message_reacts` (react log, v13): the log rows of a chat are grouped per message and folded into that message's
 * stored rows (`foldLogRows`, in seq order): a row whose seq is not above the message's `reaction_rev` was applied before and is
 * skipped, and `reaction_rev` becomes the seq of the last row applied. A message that is not stored here is folded too (message_reacts
 * has no foreign key to messages): every row up to the chat's cursor is already in message_reacts whether or not the message existed,
 * so the cursor is the rev of an unknown message; its who rows are kept, and its row, when it is stored later, starts at the cursor
 * (database.ts `storeMessage`) and drops the who rows unless the message is mine. Unknown messages are never reported as applied
 * (they draw nothing and never animate). It opens no transaction: `applyReactLog` wraps it.
 */
export function createReactLogWriter(db: DatabaseSync, me: string) {
  const selectMessage = db.prepare('SELECT sender, reaction_rev, reaction_played_rev, react_stale FROM messages WHERE conv_id = ? AND server_id = ?');
  const selectRows = db.prepare('SELECT user_id, react_key, count, reacted_at FROM message_reacts WHERE conv_id = ? AND server_id = ?');
  const deleteRows = db.prepare('DELETE FROM message_reacts WHERE conv_id = ? AND server_id = ?');
  const insertRow = db.prepare('INSERT INTO message_reacts (conv_id, server_id, user_id, react_key, count, reacted_at) VALUES (?, ?, ?, ?, ?, ?)');
  const setRev = db.prepare('UPDATE messages SET reaction_rev = ?, react_stale = 0 WHERE conv_id = ? AND server_id = ?');
  const clearStale = db.prepare('UPDATE messages SET react_stale = 0 WHERE conv_id = ? AND server_id = ? AND react_stale <> 0');
  const selectCursor = db.prepare('SELECT react_last_seq FROM conv_state WHERE conv_id = ?');
  const storedOf = (convId: number, serverId: number): StoredReactRow[] =>
    (selectRows.all(convId, serverId) as unknown as { user_id: string; react_key: string; count: number; reacted_at: number | null }[])
      .map((r) => ({ userId: r.user_id, reactKey: r.react_key, count: r.count, reactedAt: r.reacted_at }));
  /**
   * `play`: the emojis other members raised may animate (false for the first pull of a chat and for a replay of old rows: what was
   * already there never plays). Returns what was kept (a message whose rev moved), with `mismatch` clamped clears.
   */
  return function write(convId: number, rows: readonly LogRow[], opts: { play: boolean }): AppliedReact[] {
    const byMsg = new Map<number, LogRow[]>();
    for (const r of rows) byMsg.set(r.msg, [...(byMsg.get(r.msg) ?? []), r]);
    const applied: AppliedReact[] = [];
    const cursor = (selectCursor.get(convId) as { react_last_seq: number } | undefined)?.react_last_seq ?? 0;
    for (const [msg, list] of byMsg) {
      const row = selectMessage.get(convId, msg) as { sender: string; reaction_rev: number; reaction_played_rev: number; react_stale: number } | undefined;
      if (!row) {
        // Not stored (yet): fold it anyway, from the cursor; who rows are kept in case it turns out to be mine.
        const unknown = foldLogRows(storedOf(convId, msg), cursor, list, me, true);
        if (unknown.rev > cursor) {
          deleteRows.run(convId, msg);
          for (const r of unknown.rows) insertRow.run(convId, msg, r.userId, r.reactKey, r.count, r.reactedAt);
        }
        continue;
      }
      const fold = foldLogRows(storedOf(convId, msg), row.reaction_rev, list, me, row.sender === me);
      if (fold.rev <= row.reaction_rev) {
        // Nothing newer for this message: it is current as far as these rows go, so its stale mark goes.
        clearStale.run(convId, msg);
        continue;
      }
      deleteRows.run(convId, msg);
      for (const r of fold.rows) insertRow.run(convId, msg, r.userId, r.reactKey, r.count, r.reactedAt);
      setRev.run(fold.rev, convId, msg);
      // R5/R6: only an emoji others raised, and only above the seq already played, may play; a clear adds nothing.
      const added = opts.play && fold.rev > row.reaction_played_rev ? fold.up : [];
      applied.push({ conv: convId, serverId: msg, rev: fold.rev, added, ...(fold.mismatches > 0 && { mismatch: fold.mismatches }) });
    }
    return applied;
  };
}

/** A chat is due for the scheduled sync when its last one is older than this (spec §6). */
const REACT_SYNC_DUE_MS = 24 * 60 * 60 * 1000;

export function createReactionStore(db: DatabaseSync, key: Buffer, log: Logger, transaction: <T>(work: () => T) => T, me: string) {
  const writeLog = createReactLogWriter(db, me);
  const upsertSyncedAt = db.prepare('INSERT INTO conv_state (conv_id, last_react_sync_at) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET last_react_sync_at = excluded.last_react_sync_at');
  // The cursor only goes up here; markReactResync is the one place that sets it.
  const raiseLastSeq = db.prepare('INSERT INTO conv_state (conv_id, react_last_seq) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET react_last_seq = MAX(react_last_seq, excluded.react_last_seq)');
  const setLastSeq = db.prepare('INSERT INTO conv_state (conv_id, react_last_seq) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET react_last_seq = excluded.react_last_seq');
  const selectLastSeq = db.prepare('SELECT react_last_seq FROM conv_state WHERE conv_id = ?');
  const staleAll = db.prepare('UPDATE messages SET react_stale = 1 WHERE conv_id = ? AND server_id IS NOT NULL AND react_stale = 0');
  const selectStates = db.prepare('SELECT sender, reaction_rev FROM messages WHERE conv_id = ? AND server_id = ?');
  const selectStateRows = db.prepare('SELECT user_id, react_key, count, reacted_at FROM message_reacts WHERE conv_id = ? AND server_id = ?');
  const selectForStale = db.prepare('SELECT sender, react_stale FROM messages WHERE conv_id = ? AND server_id = ?');
  const setStale = db.prepare('UPDATE messages SET react_stale = ? WHERE conv_id = ? AND server_id = ?');
  const selectStale = db.prepare('SELECT server_id, reaction_rev FROM messages WHERE conv_id = ? AND server_id IS NOT NULL AND react_stale > 0 ORDER BY server_id');
  const countBadge = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conv_id = ? AND sender = ? AND recalled = 0 AND react_stale = 2');
  const selectDue = db.prepare(
    'SELECT conv_id, last_react_sync_at FROM conv_state WHERE last_react_sync_at IS NULL OR last_react_sync_at < ? ORDER BY last_react_sync_at IS NOT NULL, last_react_sync_at, conv_id LIMIT ?',
  );
  const selectRev = db.prepare('SELECT reaction_rev FROM messages WHERE conv_id = ? AND server_id = ?');
  const selectReactState = db.prepare('SELECT reaction_rev, reaction_played_rev FROM messages WHERE conv_id = ? AND server_id = ?');
  const selectReactRows = db.prepare('SELECT user_id, react_key, count FROM message_reacts WHERE conv_id = ? AND server_id = ? ORDER BY user_id, react_key');
  const raisePlayedRev = db.prepare('UPDATE messages SET reaction_played_rev = MAX(reaction_played_rev, ?) WHERE conv_id = ? AND server_id = ?');
  const upsertMember = db.prepare(
    'INSERT INTO members (conv_id, user_id, name_enc) VALUES (?, ?, ?) ON CONFLICT (conv_id, user_id) DO UPDATE SET name_enc = excluded.name_enc',
  );
  const selectMembers = db.prepare('SELECT user_id, name_enc FROM members WHERE conv_id = ? ORDER BY user_id');
  const upsertConversation = db.prepare(
    `INSERT INTO conversations (conv_id, kind, title_enc, peer_user, peer_name_enc, member_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (conv_id) DO UPDATE SET kind = excluded.kind, title_enc = excluded.title_enc, peer_user = excluded.peer_user,
       peer_name_enc = excluded.peer_name_enc, member_count = excluded.member_count, updated_at = excluded.updated_at`,
  );
  const selectConversations = db.prepare(
    'SELECT conv_id, kind, title_enc, peer_user, peer_name_enc, member_count, updated_at FROM conversations ORDER BY conv_id',
  );
  // A stored row is only replaced by a version at least as new. Its downloaded still stays unless the bytes changed (a
  // replace: rev + 1 with a new sha256), which clears it so the new one is downloaded (§6.5).
  const upsertReact = db.prepare(
    `INSERT INTO reacts (${REACT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (react_key) DO UPDATE SET react_id = excluded.react_id, name = excluded.name, owner_id = excluded.owner_id,
       rev = excluded.rev, deleted = excluded.deleted, renderer = excluded.renderer, animation_path = excluded.animation_path,
       static_path = CASE WHEN excluded.sha256 = reacts.sha256 THEN COALESCE(reacts.static_path, excluded.static_path) ELSE excluded.static_path END,
       sha256 = excluded.sha256
     WHERE excluded.rev >= reacts.rev`,
  );
  const selectReacts = db.prepare(`SELECT ${REACT_COLUMNS} FROM reacts ORDER BY react_id`);
  const selectMyReacts = db.prepare(`SELECT ${REACT_COLUMNS} FROM reacts WHERE owner_id = ? AND deleted = 0 ORDER BY react_id`);
  const setStill = db.prepare('UPDATE reacts SET static_path = ? WHERE react_key = ? AND rev = ?');
  const selectUploads = db.prepare('SELECT upload_id, name, file_path, sha256, replaces_key, status, error, created_at FROM react_uploads ORDER BY created_at DESC, upload_id');
  const upsertUpload = db.prepare(
    `INSERT INTO react_uploads (upload_id, name, file_path, sha256, replaces_key, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (upload_id) DO UPDATE SET name = excluded.name, file_path = excluded.file_path, sha256 = excluded.sha256,
       replaces_key = excluded.replaces_key, status = excluded.status, error = excluded.error`,
  );
  const deleteUpload = db.prepare('DELETE FROM react_uploads WHERE upload_id = ?');
  const selectId = db.prepare('SELECT v FROM file_meta WHERE k = ?');
  const upsertId = db.prepare('INSERT INTO file_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v');

  const sealNullable = (text: string | null, label: string): Uint8Array | null => (text === null ? null : seal(key, text, label));
  const openNullable = (enc: Uint8Array | null, label: string): string | null => (enc === null ? null : open(key, enc, label));

  return {
    messageReacts(convId: number, serverId: number): MessageReacts | null {
      const state = selectReactState.get(convId, serverId) as { reaction_rev: number; reaction_played_rev: number } | undefined;
      if (!state) return null;
      const rows = (selectReactRows.all(convId, serverId) as unknown as { user_id: string; react_key: string; count: number }[])
        .map((r): ReactCount => ({ userId: r.user_id, reactKey: r.react_key, count: r.count }));
      return { rows, reactionRev: state.reaction_rev, playedRev: state.reaction_played_rev };
    },

    /** Raises the played revision, never lowers it; a message that is not stored is a no-op. */
    markReactionPlayed(convId: number, serverId: number, rev: number): void {
      requireRevision(rev);
      transaction(() => raisePlayedRev.run(rev, convId, serverId));
    },

    /**
     * The react log (v13): `rows` of one chat are folded into their messages' rows in ONE transaction, together with the chat's
     * cursor (`react_last_seq` = max(old, lastSeq), never lower) and, when given, `last_react_sync_at`. A row that cannot be stored
     * throws before anything is written. `play`: the emojis other members raised may animate. Answers the messages whose state
     * moved, with the emojis that went up.
     */
    applyReactLog(convId: number, rows: LogRow[], lastSeq: number, opts: { syncedAt?: number; play?: boolean } = {}): AppliedReact[] {
      for (const r of rows) checkLogRow(r);
      if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) throw new Error('invalid last seq');
      if (opts.syncedAt !== undefined && !Number.isFinite(opts.syncedAt)) throw new Error('invalid synced_at');
      return transaction(() => {
        const applied = writeLog(convId, rows, { play: opts.play ?? false });
        raiseLastSeq.run(convId, lastSeq);
        if (opts.syncedAt !== undefined) upsertSyncedAt.run(convId, opts.syncedAt);
        return applied;
      });
    },

    /** The seq of the last log row applied for this chat (0: none, pull from the start of the log). */
    reactLastSeq(convId: number): number {
      return (selectLastSeq.get(convId) as { react_last_seq: number } | undefined)?.react_last_seq ?? 0;
    },

    /**
     * The server no longer keeps the rows between this device's cursor and its log start (RESYNC_REQUIRED): the chat's messages are
     * marked stale (1; a badge 2 stays) and the cursor moves to `logStartSeq - 1`, so the next pull takes what the log still holds.
     */
    markReactResync(convId: number, logStartSeq: number): void {
      if (!Number.isSafeInteger(logStartSeq) || logStartSeq < 0) throw new Error('invalid log start');
      transaction(() => {
        staleAll.run(convId);
        setLastSeq.run(convId, Math.max(0, logStartSeq - 1));
      });
    },

    /** The stored rows and seq of these messages, to fold a pulled page in memory before the write (the early draw). A message not stored is left out. */
    reactStates(convId: number, serverIds: number[]): { msg: number; rev: number; mine: boolean; rows: StoredReactRow[] }[] {
      const out: { msg: number; rev: number; mine: boolean; rows: StoredReactRow[] }[] = [];
      for (const id of serverIds) {
        const m = selectStates.get(convId, id) as { sender: string; reaction_rev: number } | undefined;
        if (!m) continue;
        const rows = (selectStateRows.all(convId, id) as unknown as { user_id: string; react_key: string; count: number; reacted_at: number | null }[])
          .map((r) => ({ userId: r.user_id, reactKey: r.react_key, count: r.count, reactedAt: r.reacted_at }));
        out.push({ msg: id, rev: m.reaction_rev, mine: m.sender === me, rows });
      }
      return out;
    },

    /** A SIGNAL for a message that is not on screen: stale (1), or 2 when it is my message and somebody else reacted (the badge). */
    markReactStale(convId: number, items: { serverId: number; badge: boolean }[]): void {
      transaction(() => {
        for (const it of items) {
          const row = selectForStale.get(convId, it.serverId) as { sender: string; react_stale: number } | undefined;
          if (!row) continue;
          const next = it.badge && row.sender === me ? 2 : Math.max(1, row.react_stale);
          if (next !== row.react_stale) setStale.run(next, convId, it.serverId);
        }
      });
    },

    staleReacts(convId: number): { serverId: number; rev: number }[] {
      return (selectStale.all(convId) as unknown as { server_id: number; reaction_rev: number }[]).map((r) => ({ serverId: r.server_id, rev: r.reaction_rev }));
    },

    reactBadge(convId: number): number {
      return (countBadge.get(convId, me) as { n: number }).n;
    },

    /** Chats whose last scheduled sync is older than 24 h (never synced first, then the oldest). */
    dueReactChats(now: number, limit: number): { conv: number; lastReactSyncAt: number | null }[] {
      return (selectDue.all(now - REACT_SYNC_DUE_MS, limit) as unknown as { conv_id: number; last_react_sync_at: number | null }[])
        .map((r) => ({ conv: r.conv_id, lastReactSyncAt: r.last_react_sync_at }));
    },

    /** The stored rev of each of these messages that this device holds (a message it does not store is left out). */
    knownRevs(convId: number, serverIds: number[]): { msg: number; rev: number }[] {
      const out: { msg: number; rev: number }[] = [];
      for (const id of serverIds) {
        const row = selectRev.get(convId, id) as { reaction_rev: number } | undefined;
        if (row) out.push({ msg: id, rev: row.reaction_rev });
      }
      return out;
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

    /** Catalogue rows, and (when given) the catalogue cursor after them, in one transaction. */
    upsertReacts(rows: ReactRecord[], catalogueRev?: number): void {
      if (catalogueRev !== undefined) requireRevision(catalogueRev);
      transaction(() => {
        for (const r of rows) {
          requireRevision(r.rev);
          upsertReact.run(r.reactKey, r.reactId, r.name, r.ownerId, r.rev, r.deleted ? 1 : 0, r.renderer, r.staticPath, r.animationPath, r.sha256);
        }
        if (catalogueRev !== undefined) upsertId.run(REACTS_REV, String(catalogueRev));
      });
    },

    /** Ordered by reactId (the builtins first). */
    reacts(): ReactRecord[] {
      return (selectReacts.all() as unknown as ReactRow[]).map(reactOf);
    },

    /** The "My reacts" tab: the owner's reacts that are not deleted, through `reacts_owner`. */
    myReacts(ownerId: string): ReactRecord[] {
      return (selectMyReacts.all(ownerId) as unknown as ReactRow[]).map(reactOf);
    },

    /** The stored catalogue cursor; 0 before the first sync. */
    reactsRev(): number {
      const v = (selectId.get(REACTS_REV) as { v: string } | undefined)?.v;
      return v === undefined ? 0 : Number(v);
    },

    /** My custom react uploads, newest first. */
    reactUploads(): ReactUploadRecord[] {
      return (selectUploads.all() as unknown as { upload_id: string; name: string; file_path: string | null; sha256: string; replaces_key: string | null; status: ReactUploadRecord['status']; error: string | null; created_at: number }[])
        .map((r) => ({ uploadId: r.upload_id, name: r.name, filePath: r.file_path, sha256: r.sha256, replacesKey: r.replaces_key, status: r.status, error: r.error, createdAt: r.created_at }));
    },

    saveReactUpload(r: ReactUploadRecord): void {
      upsertUpload.run(r.uploadId, r.name, r.filePath, r.sha256, r.replacesKey, r.status, r.error, r.createdAt);
    },

    deleteReactUpload(uploadId: string): void {
      deleteUpload.run(uploadId);
    },

    /** Ready (§6.5): ONE transaction upserts the react and deletes the upload row. */
    finishReactUpload(uploadId: string, react: ReactRecord): void {
      requireRevision(react.rev);
      transaction(() => {
        upsertReact.run(react.reactKey, react.reactId, react.name, react.ownerId, react.rev, react.deleted ? 1 : 0, react.renderer, react.staticPath, react.animationPath, react.sha256);
        deleteUpload.run(uploadId);
      });
    },

    /** Records the downloaded still of `reactKey` at `rev`; false when the row moved on (or is gone) meanwhile. */
    setReactStill(reactKey: string, rev: number, staticPath: string): boolean {
      return Number(setStill.run(staticPath, reactKey, rev).changes) > 0;
    },
  };
}

export type SqliteReactionStore = ReturnType<typeof createReactionStore>;
