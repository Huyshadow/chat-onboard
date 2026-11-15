import type { ConversationRecord, MemberRecord, MessageFrame, MessageReacts, ReactChange, ReactRecord, ReactSnapshot } from '@shared/domain/chat-domain';

export interface FrameWrite {
  seq: number;
  frameId: string | null;
  frameRev: number;
}

/** Reaction frames, the per-conversation event cursor and the offline caches; both storage adapters implement it. */
export interface ReactionStorage {
  /** Null when the message is not stored. */
  frame(convId: number, seq: number): Promise<MessageFrame | null>;
  /** Stores the frame only when `frameRev` is newer than the stored one; false when stale or the message is not stored. */
  setFrame(convId: number, seq: number, frameId: string | null, frameRev: number): Promise<boolean>;
  eventCursor(convId: number): Promise<number>;
  /** Moves the cursor forward only and returns it; a conversation with no stored state stays at 0. */
  advanceEventCursor(convId: number, eventSeq: number): Promise<number>;
  /**
   * One page of frame changes and the cursor after it, in ONE transaction (KR3/KR4 catch-up rule): each frame is
   * stored only when newer and its message is stored; the cursor only moves forward. Returns the cursor.
   */
  applyFrames(convId: number, frames: FrameWrite[], eventCursor: number): Promise<number>;
  /** Null when the message is not stored. */
  messageReacts(convId: number, seq: number): Promise<MessageReacts | null>;
  /**
   * Reaction changes and the cursor after them, in ONE transaction. A change to a message that is not stored is skipped,
   * and so is one not newer than the row it changes, its member's last clear or the last full set. A cursor of 0 leaves
   * the cursor where it is (an ACK that is not the next event). Returns the cursor.
   */
  applyReactChanges(convId: number, changes: ReactChange[], eventCursor: number): Promise<number>;
  /** History-page sets, each replacing a stored message's reactions only when newer than its last full set. */
  applyReactSnapshots(convId: number, snapshots: ReactSnapshot[]): Promise<void>;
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
