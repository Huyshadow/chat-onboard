/** Business values shared across processes; validation belongs at the IPC/protocol boundaries. */
export interface ConvMeta {
  convId: number;
  cursor: number;
  lastSeq: number;
  readSeq: number;
}

/**
 * The window's view of a conversation (the pre-v1 `conv_state` columns the list and history queries read): `cursor` and
 * `lastSeq` are the highest stored server_id, `readSeq` my read id. Sync progress is `synced_id` (SyncPage), not this.
 */
export type ConvState = Omit<ConvMeta, 'convId'>;

export interface StoredAttachment {
  mediaId: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
}

export interface StoredMessage {
  convId: number;
  serverId: number;
  serverMsgId: string;
  sender: string;
  body: string;
  ts: number;
  attachment?: StoredAttachment;
  clientMsgId?: string;
  /**
   * The sender's device. With `sender` and `clientMsgId` it is the row's key (v1 ERD): my own row is matched on it and
   * turned sent, never stored twice. Absent: my own message is taken as this device's, another sender's as ''.
   */
  senderDeviceId?: string;
  /**
   * The wire message's `reaction_revision` when it arrived; absent (0) for a message this device sent. Only the first
   * stored copy uses it, as the baseline of `MessageReacts.playedRev`: reactions already there never play.
   */
  reactionRev?: number;
  /** G5: the server had already recalled it (a history page): stored blank and marked recalled, never unread. */
  recalled?: boolean;
}

/** One conversation of a too_far snapshot (F6): its head and my read id on the server. */
export interface ConvHead {
  convId: number;
  lastServerId: number;
  readId: number;
  /** The last message's time (Unix ms, 0 when empty). */
  lastTs?: number;
}

/**
 * What one inbound page (a push, a getDifference page or an ACK) writes. Messages, `synced_id` per conversation and
 * `pts` are saved in ONE transaction: if any write fails none of the three changes (spec F4).
 */
export interface SyncPage {
  messages: StoredMessage[];
  /** conv_id -> synced_id: the highest server_id with no gap below it. Never lowered by the store. */
  syncedIds: Map<number, number>;
  /** The stored pts is max(stored, page.pts), unless `snapshot` is set. */
  pts: number;
  /** A too_far snapshot after a server wipe: `pts` is written exactly as given, even lower. `synced_id` stays monotonic. */
  snapshot?: boolean;
  /**
   * too_far (spec D2), with `snapshot`: every conversation the server lists. One whose head is past my synced_id loses its
   * sent rows (and their reactions); its history_from goes back to NULL, its synced_id and view head become the head.
   * Every listed conversation gets my read id and its unread count. Others, the outbox and drafts are kept.
   */
  heads?: ConvHead[];
  /** conv_id -> my read id, raised (never lowered) in the same transaction: my own message is read (spec G6). */
  readIds?: Map<number, number>;
  /** Messages recalled (G5): their stored copy loses its body and attachment in the same transaction. */
  recalls?: { convId: number; serverId: number }[];
}

/** One member's `conv_receipts` row. My own row holds my `readId`. `delivered` and `read` only go up. */
export interface ReceiptRow {
  convId: number;
  userId: string;
  deliveredId: number;
  readId: number;
  readAt: number | null;
}

export interface OutboxAttachment {
  /** Opaque, session-scoped identifier; file mechanics stay in the chat adapter. */
  source: string;
  name: string;
  size: number;
  mime: string;
  sha256?: string;
  mediaId?: string;
}

/** Persisted DAL DTO. The native path remains unchanged on disk and IPC. */
export interface PersistedOutboxAttachment {
  path: string;
  name: string;
  size: number;
  mime: string;
  sha256?: string;
  mediaId?: string;
}

export type UnsentStatus = 'uploading' | 'pending' | 'failed';

/**
 * v1 ERD: one of my `messages` rows that has no server_id yet (status uploading · pending · failed). The row is keyed
 * by (me, my device, client_msg_id); the id never changes, and once the row is `sent` it never goes back (spec §6.2).
 * `A` is the attachment as the side holding the row sees it: a source handle in the chat process, a path on the DAL.
 */
export interface UnsentRow<A = OutboxAttachment> {
  clientMsgId: string;
  convId: number;
  body: string;
  ts: number;
  status: UnsentStatus;
  /** Send fails counted so far (max 5, then `failed`). */
  attempts: number;
  attachment?: A;
}

export type PersistedUnsentRow = UnsentRow<PersistedOutboxAttachment>;

/**
 * One write of the DAL writer queue; a batch of them is one transaction. Every op only touches my rows that are not
 * `sent` yet, except `markSent`, which writes the row as sent (inserting it if its save was lost).
 * - `saveUnsent`: insert the row, or replace its content and status (attempts stay as stored once it exists).
 * - `setStatus` / `setAttempts`: one field of an unsent row.
 * - `markSent`: the ACKed message, sent, with its server_id.
 * - `deleteUnsent`: a failed row the user discarded (or one the store had no room for).
 * - `receipts`: conv_receipts rows (mine and the others'); delivered, read and read_at only go up, a read implies delivered.
 */
export type WriteOp<A = OutboxAttachment> =
  | { op: 'saveUnsent'; row: UnsentRow<A> }
  | { op: 'setStatus'; clientMsgId: string; status: UnsentStatus }
  | { op: 'setAttempts'; clientMsgId: string; attempts: number }
  | { op: 'markSent'; message: StoredMessage }
  | { op: 'deleteUnsent'; clientMsgId: string }
  | { op: 'receipts'; rows: ReceiptRow[] };

/** One member's count of one react on a message; `rev` is the message revision that last set it. */
export interface ReactCount {
  userId: string;
  reactKey: string;
  count: number;
  rev: number;
}

/** A message's reactions as stored: counts without the clear markers, the newest revision seen, the last full set's revision. */
export interface MessageReacts {
  rows: ReactCount[];
  reactionRev: number;
  baseRev: number;
  /** The newest revision the receiver has played (or that was already there when the message arrived); absent reads as 0. */
  playedRev?: number;
}

/**
 * One reaction change from an ACK or an EVENT. `set` stores a member's absolute count for a react; `clear` removes all of
 * that member's reacts. Applied only when `rev` is newer than the row it changes, that member's last clear on the message,
 * and the last full set loaded from a history page.
 */
export type ReactChange =
  | { kind: 'set'; seq: number; userId: string; reactKey: string; count: number; rev: number }
  | { kind: 'clear'; seq: number; userId: string; rev: number };

/** A message's whole reaction set at `rev`, as a history page carries it. */
export interface ReactSnapshot {
  seq: number;
  rev: number;
  rows: { userId: string; reactKey: string; count: number }[];
}

/** A member's display name, kept for the reactions dialog offline. */
export interface MemberRecord {
  userId: string;
  name: string;
}

/** A cached conversation for the offline chat list. */
export interface ConversationRecord {
  convId: number;
  kind: 'direct' | 'group';
  title: string | null;
  peerUser: string | null;
  peerName: string | null;
  memberCount: number;
  updatedAt: number;
}

/** A chat list row as the account service names it (the offline chat list keeps the last answer). */
export interface ConversationTitleRow { convId: number; kind: 'direct' | 'group'; title: string | null; peer: string | null; memberCount: number }

export function conversationRecordOf(t: ConversationTitleRow, updatedAt: number): ConversationRecord {
  return { convId: t.convId, kind: t.kind, title: t.title, peerUser: null, peerName: t.peer, memberCount: t.memberCount, updatedAt };
}

export function conversationTitleOf(r: ConversationRecord): ConversationTitleRow {
  return { convId: r.convId, kind: r.kind, title: r.title, peer: r.peerName, memberCount: r.memberCount };
}

/**
 * The six seeded reacts (backend migrations, ids ...0001-0006): what the picker lists and the engine knows until the
 * device keeps a catalogue from the server.
 */
export const SEEDED_REACTS = [
  { id: '00000000-0000-7000-8000-000000000001', key: 'like', label: 'Like', glyph: '👍' },
  { id: '00000000-0000-7000-8000-000000000002', key: 'heart', label: 'Heart', glyph: '❤️' },
  { id: '00000000-0000-7000-8000-000000000003', key: 'haha', label: 'Haha', glyph: '😆' },
  { id: '00000000-0000-7000-8000-000000000004', key: 'wow', label: 'Wow', glyph: '😮' },
  { id: '00000000-0000-7000-8000-000000000005', key: 'sad', label: 'Sad', glyph: '😢' },
  { id: '00000000-0000-7000-8000-000000000006', key: 'angry', label: 'Angry', glyph: '😠' },
] as const;

/** A cached reaction asset from the react catalog. */
export interface ReactRecord {
  reactId: string;
  reactKey: string;
  renderer: string;
  staticPath: string;
  animationPath: string | null;
  sha256: string;
}
