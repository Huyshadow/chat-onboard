import type { ConversationRecord, MemberRecord, MessageReacts, ReactRecord } from '@shared/domain/chat-domain';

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
