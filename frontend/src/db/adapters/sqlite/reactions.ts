import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Logger } from '@platform/logger';
import type { ConversationRecord, MemberRecord, MessageReacts, ReactCount, ReactRecord, ReactSet, ReactUploadRecord } from '@shared/domain/chat-domain';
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
 * The one writer of `message_reacts` (§8.8): a message's rows are replaced as a whole when the set's rev is newer than the
 * stored `reaction_rev`. It opens no transaction: applyUpdates and saveHistory call it inside theirs, so a page's sets,
 * messages and pts are written together or not at all.
 */
export function createReactSetWriter(db: DatabaseSync) {
  const selectRev = db.prepare('SELECT reaction_rev FROM messages WHERE conv_id = ? AND server_id = ?');
  const deleteRows = db.prepare('DELETE FROM message_reacts WHERE conv_id = ? AND server_id = ?');
  const insertRow = db.prepare('INSERT INTO message_reacts (conv_id, server_id, user_id, react_key, count) VALUES (?, ?, ?, ?, ?)');
  const setRev = db.prepare('UPDATE messages SET reaction_rev = ?, reacts_base_rev = ? WHERE conv_id = ? AND server_id = ?');
  /** True when stored. A message not stored here (F8) and a rev that is not newer are skipped; a count below 1 is never stored. */
  return function replaceReactSet(set: ReactSet): boolean {
    requireRevision(set.rev);
    for (const r of set.rows) if (!Number.isSafeInteger(r.count) || r.reactKey === '') throw new Error('invalid react count');
    const state = selectRev.get(set.convId, set.serverId) as { reaction_rev: number } | undefined;
    if (!state || set.rev <= state.reaction_rev) return false;
    deleteRows.run(set.convId, set.serverId);
    for (const r of set.rows) if (r.count >= 1) insertRow.run(set.convId, set.serverId, r.userId, r.reactKey, r.count);
    setRev.run(set.rev, set.rev, set.convId, set.serverId);
    return true;
  };
}

export function createReactionStore(db: DatabaseSync, key: Buffer, log: Logger, transaction: <T>(work: () => T) => T) {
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
