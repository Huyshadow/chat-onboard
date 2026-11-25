import type { ConversationRecord, MemberRecord, MessageReacts, ReactChange, ReactRecord, ReactSnapshot } from '@shared/domain/chat-domain';

/** Reaction counts, the per-conversation event cursor and the offline caches; both storage adapters implement it. */
export interface ReactionStorage {
  eventCursor(convId: number): Promise<number>;
  /** Moves the cursor forward only and returns it; a conversation with no stored state stays at 0. */
  advanceEventCursor(convId: number, eventSeq: number): Promise<number>;
  /** Null when the message is not stored. `playedRev` is always set. */
  messageReacts(convId: number, seq: number): Promise<MessageReacts | null>;
  /**
   * Reaction changes and the cursor after them, in ONE transaction. A change to a message that is not stored is skipped,
   * and so is one not newer than the row it changes, its member's last clear or the last full set. A cursor of 0 leaves
   * the cursor where it is (an ACK that is not the next event). Returns the cursor.
   */
  applyReactChanges(convId: number, changes: ReactChange[], eventCursor: number): Promise<number>;
  /** History-page sets, each replacing a stored message's reactions only when newer than its last full set. */
  applyReactSnapshots(convId: number, snapshots: ReactSnapshot[]): Promise<void>;
  /** Raises the message's played revision to `rev` (never lowers it); a message that is not stored is a no-op. */
  markReactionPlayed(convId: number, seq: number, rev: number): Promise<void>;
  upsertMembers(convId: number, rows: MemberRecord[]): Promise<void>;
  /** Ordered by userId. */
  members(convId: number): Promise<MemberRecord[]>;
  upsertConversations(rows: ConversationRecord[]): Promise<void>;
  /** Ordered by convId. */
  conversations(): Promise<ConversationRecord[]>;
  upsertReacts(rows: ReactRecord[]): Promise<void>;
  /** Ordered by reactId. */
  reacts(): Promise<ReactRecord[]>;
}
