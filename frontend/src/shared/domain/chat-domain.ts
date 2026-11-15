/** Business values shared across processes; validation belongs at the IPC/protocol boundaries. */
export interface ConvMeta {
  convId: number;
  cursor: number;
  lastSeq: number;
  readSeq: number;
}

export interface ConvState extends Omit<ConvMeta, 'convId'> {
  /** Highest contiguous stored seq; messages above a gap wait for history. */
  above: Set<number>;
}

export interface StoredAttachment {
  mediaId: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
}

export interface StoredMessage {
  convId: number;
  seq: number;
  serverMsgId: string;
  sender: string;
  body: string;
  ts: number;
  attachment?: StoredAttachment;
  clientMsgId?: string;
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

export interface OutboxEntry {
  clientMsgId: string;
  convId: number;
  body: string;
  ts: number;
  state: 'uploading' | 'pending' | 'failed';
  attachment?: OutboxAttachment;
}

export interface PersistedOutboxEntry extends Omit<OutboxEntry, 'attachment'> {
  attachment?: PersistedOutboxAttachment;
}

/** The reaction frame on a stored message; a message never framed reads `{ frameId: null, frameRev: 0 }`. */
export interface MessageFrame {
  frameId: string | null;
  frameRev: number;
}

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

/** A cached reaction asset from the react catalog. */
export interface ReactRecord {
  reactId: string;
  reactKey: string;
  renderer: string;
  staticPath: string;
  animationPath: string | null;
  sha256: string;
}
