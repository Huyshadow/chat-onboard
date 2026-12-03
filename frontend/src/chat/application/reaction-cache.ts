import type { AppliedReact, ConversationRecord, LatestOnMine, MemberRecord, MessageReacts, PulledMsg, ReactRecord, ReactUploadRecord } from '@shared/domain/chat-domain';

/**
 * What a device keeps beside the v1 ERD tables: a message's stored reactions and played revision, member names and the
 * chat list for offline, and the react catalogue. Both storage adapters implement it. Reaction states are written by
 * `applyReactState` (an ACK, a pull) and by `SyncStorage.applyUpdates` / `saveHistory` (a message row that carries its reactions).
 */
export interface ReactionSyncCheckpoint {
  after: number;
  anchor: string;
  kind: 'delta' | 'snapshot';
}

export interface ReactionApplyOptions {
  syncedAt?: number;
  snapshot?: boolean;
  latestOnMine?: LatestOnMine;
  checked?: number[];
  checkpoint?: ReactionSyncCheckpoint | null;
}

export interface ReactionCache {
  /** Null when the message is not stored. `playedRev` is always set. */
  messageReacts(convId: number, seq: number): Promise<MessageReacts | null>;
  /** Raises the message's played revision to `rev` (never lowers it); a message that is not stored is a no-op. */
  markReactionPlayed(convId: number, seq: number, rev: number): Promise<void>;
  /**
   * One rule for an ACK, a pull answer and a snapshot (`rev <= local` skips, a message this device does not store is skipped, the
   * rest applies): counts and mine are replaced, `who` too on my messages, `react_stale` is cleared, and `last_react_sync_at`
   * moves to `syncedAt`, all in ONE transaction. A state that cannot be stored rejects and writes nothing. Answers what was kept,
   * with the emojis whose count went up. `checked` names asked messages the answer did not return (already current): their stale
   * mark goes too. A snapshot also replaces the `who` list of my message that is at the same rev.
   */
  applyReactState(conv: number, msgs: PulledMsg[], opts?: ReactionApplyOptions): Promise<AppliedReact[]>;
  /** SIGNALs for messages not on screen: stale (at least 1), or 2 when `badge` is set and the message is mine; a message not stored is skipped. */
  markReactStale(conv: number, items: { serverId: number; badge: boolean }[]): Promise<void>;
  /** The chat's stale messages with the rev held for each. */
  staleReacts(conv: number): Promise<{ serverId: number; rev: number }[]>;
  /** My messages of the chat with `react_stale = 2`: the chat's reaction badge. */
  reactBadge(conv: number): Promise<number>;
  /** Chats due for the scheduled sync: never synced first, then the oldest, only those last synced more than 24 h ago. */
  dueReactChats(now: number, limit: number): Promise<{ conv: number; lastReactSyncAt: number | null; checkpoint?: ReactionSyncCheckpoint }[]>;
  /** The stored `reaction_rev` of each of these messages the device holds (a message it does not store is left out). */
  knownRevs(conv: number, serverIds: number[]): Promise<{ msg: number; rev: number }[]>;
  /** Revisions of cached messages, including ones outside the current viewport. */
  allKnownReactRevs?(conv: number): Promise<{ msg: number; rev: number }[]>;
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
