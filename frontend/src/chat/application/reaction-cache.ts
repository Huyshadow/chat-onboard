import type { ConversationRecord, MemberRecord, MessageReacts, ReactRecord, ReactSaved, ReactUploadRecord } from '@shared/domain/chat-domain';

/**
 * What a device keeps beside the v1 ERD tables: a message's stored reactions and played revision, member names and the
 * chat list for offline, and the react catalogue. Both storage adapters implement it. The reaction rows themselves are
 * written only by `SyncStorage.applyUpdates` / `saveHistory` (a full set at a newer rev, §8.8), never from here.
 */
export interface ReactionCache {
  /** Null when the message is not stored. `playedRev` is always set. */
  messageReacts(convId: number, seq: number): Promise<MessageReacts | null>;
  /** Raises the message's played revision to `rev` (never lowers it); a message that is not stored is a no-op. */
  markReactionPlayed(convId: number, seq: number, rev: number): Promise<void>;
  /**
   * C4/C5 → C6 on this device (spec 6.6): my READ of a message's reactions (`reaction_seen_rev = max(old, rev)`) is written at
   * once, the badge recounted, and the receiver state after it is returned (null when the message is not stored).
   */
  markReactRead(convId: number, serverId: number, rev: number): Promise<ReactSaved | null>;
  /** My messages of a chat with a reaction not read yet, with the rev to read (Mark all read). */
  unreadReacts(convId: number): Promise<{ serverId: number; rev: number }[]>;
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
  /** My custom react uploads (ERD `react_uploads`), newest first. */
  reactUploads(): Promise<ReactUploadRecord[]>;
  saveReactUpload(row: ReactUploadRecord): Promise<void>;
  deleteReactUpload(uploadId: string): Promise<void>;
  /** Ready: ONE transaction upserts the react and deletes the upload row (§6.5). */
  finishReactUpload(uploadId: string, react: ReactRecord): Promise<void>;
}
