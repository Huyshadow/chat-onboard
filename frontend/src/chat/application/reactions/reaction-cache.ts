import type { AppliedReact, ConversationRecord, LogRow, MemberRecord, MessageReacts, ReactPartName, ReactRecord, ReactUploadRecord } from '@shared/domain/chat-domain';
import type { StoredReactRow } from '@shared/domain/react-state';

/**
 * What a device keeps beside the v1 ERD tables: a message's stored reactions and played seq, member names and the chat list for
 * offline, and the react catalogue. Both storage adapters implement it. Reactions are written by `applyReactLog` only (the react log,
 * protocol v11): a message row carries none and an ACK writes none.
 */
export interface ReactionApplyOptions {
  /** The server's `synced_at` of a scheduled sync (ms): `last_react_sync_at` moves to it in the same transaction. */
  syncedAt?: number;
  /** The emojis other members raised may animate (false: first pull of a chat, a replay, a scheduled sync). */
  play?: boolean;
}

export interface ReactionCache {
  /** Null when the message is not stored. `playedRev` is always set. */
  messageReacts(convId: number, seq: number): Promise<MessageReacts | null>;
  /** Raises the message's played seq to `rev` (never lowers it); a message that is not stored is a no-op. */
  markReactionPlayed(convId: number, seq: number, rev: number): Promise<void>;
  /**
   * The react log of one chat: `rows` (a page of GET /reacts/log) are folded per message (`foldLogRows`: a row at or below the
   * message's `reaction_rev` is skipped, a message this device does not store is skipped) and written, `react_stale` of the messages
   * that got rows is cleared, and the chat's cursor `react_last_seq` becomes max(old, `lastSeq`), all in ONE transaction. A row
   * that cannot be stored rejects and writes nothing. Answers the messages whose state moved, with the emojis other members raised.
   */
  applyReactLog(conv: number, rows: LogRow[], lastSeq: number, opts?: ReactionApplyOptions): Promise<AppliedReact[]>;
  /** The seq of the last log row applied for the chat (0: none yet). */
  reactLastSeq(conv: number): Promise<number>;
  /**
   * RESYNC_REQUIRED: the server no longer keeps the rows between this device's cursor and its log start. The chat's messages
   * become stale and the cursor moves to `logStartSeq - 1`.
   */
  markReactResync(conv: number, logStartSeq: number): Promise<void>;
  /** The stored rows and seq of these messages (a message not stored is left out): the receiver folds a page in memory with them to draw before the write. */
  reactStates(conv: number, serverIds: number[]): Promise<{ msg: number; rev: number; mine: boolean; rows: StoredReactRow[] }[]>;
  /** SIGNALs for messages not on screen: stale until a pull brings their rows; a message not stored is skipped. */
  markReactStale(conv: number, serverIds: number[]): Promise<void>;
  /** The chat's stale messages with the rev held for each. */
  staleReacts(conv: number): Promise<{ serverId: number; rev: number }[]>;
  /** Chats due for the scheduled sync: never synced first, then the oldest, only those last synced more than 24 h ago. */
  dueReactChats(now: number, limit: number): Promise<{ conv: number; lastReactSyncAt: number | null }[]>;
  /** The stored `reaction_rev` (seq of the last applied log row) of each of these messages the device holds (a message it does not store is left out). */
  knownRevs(conv: number, serverIds: number[]): Promise<{ msg: number; rev: number }[]>;
  upsertMembers(convId: number, rows: MemberRecord[]): Promise<void>;
  /** Ordered by userId. */
  members(convId: number): Promise<MemberRecord[]>;
  upsertConversations(rows: ConversationRecord[]): Promise<void>;
  /** Ordered by convId. */
  conversations(): Promise<ConversationRecord[]>;
  /**
   * Catalogue rows keyed by reactKey, and (when given) the catalogue cursor after them, in one transaction. A stored row
   * is replaced only by a version at least as new; its downloaded still stays unless the sha256 changed (§6.5).
   */
  upsertReacts(rows: ReactRecord[], catalogueRev?: number): Promise<void>;
  /** Ordered by reactId (the builtins first). */
  reacts(): Promise<ReactRecord[]>;
  /** "My reacts": the owner's reacts that are not deleted, through the owner index. */
  myReacts(ownerId: string): Promise<ReactRecord[]>;
  /** The catalogue cursor (GET /reacts?since_rev=); 0 before the first sync. */
  reactsRev(): Promise<number>;
  /** Records a downloaded still for `reactKey` at `rev`; false when the stored row moved on meanwhile. */
  setReactStill(reactKey: string, rev: number, staticPath: string): Promise<boolean>;
  /** Records the saved file of one `part` of `reactKey` at `rev`; false when the stored row moved on (rev) or has no such part. */
  setReactPart(reactKey: string, rev: number, part: ReactPartName, localPath: string): Promise<boolean>;
  /** My custom react uploads (ERD `react_uploads`), newest first. */
  reactUploads(): Promise<ReactUploadRecord[]>;
  saveReactUpload(row: ReactUploadRecord): Promise<void>;
  deleteReactUpload(uploadId: string): Promise<void>;
  /** Ready: ONE transaction upserts the react and deletes the upload row (§6.5). */
  finishReactUpload(uploadId: string, react: ReactRecord): Promise<void>;
}
