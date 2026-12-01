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
   * The wire message's `reaction_revision` when it arrived; absent (0) for a message this device sent. The first stored
   * copy uses it as the baseline of `MessageReacts.playedRev` (reactions already there never play). With `reactions` (a
   * history page, F8) it is also the revision of that set.
   */
  reactionRev?: number;
  /** A history row's full reaction set at `reactionRev` (F8, §8.8); it replaces the stored set when newer. */
  reactions?: ReactCount[];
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
  /**
   * Reaction sets (F8, §8.8) of `react` updates and of message updates that carry reactions: each replaces its message's
   * rows as a whole when `rev` is newer than the stored `reaction_rev`, and is skipped when it is not or when the message
   * is not stored here (history brings it later). Written after the page's messages, in the same transaction.
   */
  reactSets?: ReactSet[];
  /**
   * `react_read` updates (spec 6.6 C2 → C6, from my other devices): each raises the message's `reaction_seen_rev` to `rev`
   * (never lowers it) and recounts `react_unread`, in the same transaction.
   */
  reactReads?: { convId: number; serverId: number; rev: number }[];
}

/** A reaction set the store kept: the engine tells the Page about it after the commit (`reactsSaved`). */
export interface ReactSaved {
  convId: number;
  serverId: number;
  rev: number;
  /**
   * The receiver state after the set (my message only, G13): unread = another member's reaction not read yet. Absent: not my
   * message, so there is no state to tell.
   */
  unread?: boolean;
  /** Other members' reactions this set added or raised (G13); the newest names who reacted with what, for a notification. */
  added?: ReactCount[];
  /** Set for a `react_read` (mine, from another device or this one): `rev` is the rev read, not a stored set. */
  read?: true;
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

/** One member's count (≥ 1) of one react on a message; `message_reacts` (ERD) has no per-row rev. */
export interface ReactCount {
  userId: string;
  reactKey: string;
  count: number;
}

/** A message's whole reaction set at `rev`, as a `react` update, a message update or a history row carries it (§8.8). */
export interface ReactSet {
  convId: number;
  serverId: number;
  rev: number;
  rows: ReactCount[];
}

/**
 * The tap behind a `react` update (§6.5): who tapped what. The tapping device matches its +1 overlay by `clientReactId`
 * (D1); the author's pill plays another member's `add` (spec 5.6). `reactKey` is null for a `clear`.
 */
export interface ReactOp {
  user: string;
  device: string;
  clientReactId: string;
  reactKey: string | null;
  op: 'add' | 'clear';
  effect?: 'big';
  rev: number;
}

/**
 * One op of a REACT batch, in the wire's names (protocol v10): the Page's sender lane hands it to the chat process, which
 * relays it unchanged. `msg` is the message's server_id, `emoji` its react_key. `clear` with an emoji removes that emoji
 * of mine, `clear` without one removes all of mine on the message. `effect` is `big` for a long press.
 */
export interface ReactOpWire {
  client_react_id: string;
  msg: number;
  op: 'add' | 'clear';
  emoji?: string;
  effect?: 'big';
}

/** One message's reaction state after a batch (REACT_ACK_BATCH `msgs`, and a pull answer without `who`). */
export interface ReactMsgState {
  msg: number;
  rev: number;
  counts: Record<string, number>;
  mine: string[];
}

/**
 * The answer to one REACT batch (REACT_ACK_BATCH). `ids` are the batch's client_react_ids. OK: the batch was decided,
 * `msgs` has one state per message and `rejected` the ops that cannot apply (final, never resent). RATE_LIMITED / RETRY
 * decided nothing: resend the same batch (after `retry_after_ms` for RATE_LIMITED).
 */
export type ReactAck =
  | { conv: number; ids: string[]; status: 'OK'; msgs: ReactMsgState[]; rejected?: { client_react_id: string; code: string }[] }
  | { conv: number; ids: string[]; status: 'RATE_LIMITED'; retry_after_ms: number }
  | { conv: number; ids: string[]; status: 'RETRY' };

/** REACT_SIGNAL (S to C push, no counts): these messages' reactions changed; the receiver pulls them by rev. */
export interface ReactSignal {
  type: 'REACT_SIGNAL';
  conv: number;
  msgs: { msg: number; rev: number; by: string; effect?: 'big' }[];
}

/**
 * What the chat process (Engine) tells the Page about reactions, in the order things happened: the answer to a REACT
 * batch (`ack`: saves nothing), a committed reaction set with the taps behind it (`saved`: the only thing that writes
 * `message_reacts`, after its commit), a getDifference loop that ended caught up, and my own message getting its
 * server_id (the F7 gate of taps on it opens).
 */
export type ReactEvent =
  /** The batch's answer. `applied`: per message of an OK ack, whether its state was newer than the store's (false: a newer pull already held it). */
  | { type: 'ack'; ack: ReactAck; applied?: { msg: number; applied: boolean }[] }
  | { type: 'saved'; convId: number; serverId: number; rev: number; ops: ReactOp[] }
  /**
   * The receiver state of my message after a saved set or a `react_read` (spec 6.6, G13): `unread` is C2 (or, false, C6 / REACTION
   * REMOVED / my own reaction); `reactKey`, `from` and `effect` name the newest reaction by someone else that this set added.
   */
  | { type: 'state'; convId: number; serverId: number; unread: boolean; rev: number; reactKey?: string; effect?: 'big'; from?: string }
  | { type: 'caughtUp' }
  | { type: 'messageAcked'; clientMsgId: string; serverId: number };

/** A message's reactions as stored: every member's counts and the revision of that set (`messages.reaction_rev`). */
export interface MessageReacts {
  rows: ReactCount[];
  reactionRev: number;
  /** The newest revision the receiver has played (or that was already there when the message arrived); absent reads as 0. */
  playedRev?: number;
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

/**
 * One react of the device's catalogue (v1 ERD `reacts`, spec §6.5), keyed by `reactKey`: `message_reacts.react_key`
 * joins it. Builtins have `ownerId` null; custom reacts are their owner's. `rev` is +1 on every replace (re-download);
 * `deleted` hides it in the picker while old messages still draw it. `staticPath` is the downloaded still (for a
 * custom react `media/<id>`, for a builtin its bundled asset path); null = not downloaded yet, drawn as a placeholder.
 * `reactId` (extra column, like `renderer` and `sha256`) is the server id of the newest version, which a REACT op
 * still names until v1/4 moves the ops to react_key.
 */
export interface ReactRecord {
  reactKey: string;
  reactId: string;
  name: string;
  ownerId: string | null;
  rev: number;
  deleted: boolean;
  renderer: string;
  staticPath: string | null;
  animationPath: string | null;
  sha256: string;
}

/** The catalogue row as the view shows it: a custom react's downloaded still (`media/<id>`) becomes its media id. */
export function reactViewOf(r: ReactRecord): { id: string; key: string; name: string; ownerId: string | null; rev: number; deleted: boolean; stillMediaId: string | null } {
  const still = r.ownerId !== null && r.staticPath?.startsWith('media/') ? r.staticPath.slice('media/'.length) : null;
  return { id: r.reactId, key: r.reactKey, name: r.name, ownerId: r.ownerId, rev: r.rev, deleted: r.deleted, stillMediaId: still };
}

export const MAX_REACT_BYTES = 10 * 1024 * 1024;

/**
 * One custom react upload of mine (v1 ERD `react_uploads`, spec §6.5): uploading → processing → rejected; ready moves it
 * into `reacts` and deletes this row in one transaction. `filePath` is the kept file until ready (desktop: a path; web:
 * a blob key, Ruling R5). `replacesKey` set = replace that react of mine (rev + 1).
 */
export interface ReactUploadRecord {
  uploadId: string;
  name: string;
  filePath: string | null;
  sha256: string;
  replacesKey: string | null;
  status: 'uploading' | 'processing' | 'rejected';
  error: string | null;
  createdAt: number;
}

export function reactUploadViewOf(row: ReactUploadRecord) {
  const { uploadId, name, status, error } = row;
  return { uploadId, name, status, error };
}

// The receiver state machine on the message author's devices (spec §6.6, C0–C6; G13), as pure functions.
//
// A message's state is three revisions beside `reaction_rev`: `otherRev` (the rev of the newest reaction by someone else)
// and `seenRev` (the rev up to which I have read), with unread = `otherRev > seenRev`. The diff of the stored set with the
// new one, per reactor, is what moves them: nothing is parsed from the event itself (G13). Animation is not decided here
// (C4 / C5 are the Page's: only it knows that the pill is on screen and the window is active).

export type ReactRow = ReactCount;

export interface MsgReactState {
  /** The message is mine. The C-states are the author's: a message of somebody else is never unread. */
  mine: boolean;
  reactionRev: number;
  /** I have read up to this rev (my own `REACT_READ`, or one from another of my devices). */
  seenRev: number;
  /** The rev of the newest reaction by somebody else (0: none yet). */
  otherRev: number;
  /** The newest rev whose animation played (§8.6). */
  playedRev: number;
}

/** `animate` is always false: a saved reaction never plays by itself, the Page plays it once it is seen (C4 → C5). */
export type ReceiverEffect = { unread: boolean; badgeDelta: -1 | 0 | 1; animate: false };

const unreadOf = (s: MsgReactState): boolean => s.mine && s.otherRev > s.seenRev;
const delta = (before: MsgReactState, after: MsgReactState): -1 | 0 | 1 => (Number(unreadOf(after)) - Number(unreadOf(before))) as -1 | 0 | 1;

/**
 * One saved react update for a message: the stored set (`before`) against the new one (`after`) at `rev`.
 * - Not my message: nothing is unread (only `reactionRev` moves).
 * - A reaction of mine (any of my devices) is OWN REACTION: the pill only, never unread, badge or animation.
 * - Someone else's new reaction or a higher count: `otherRev = rev`, unread. More taps while unread change the count only.
 * - Someone else's reaction gone and none of theirs left: nothing is left to see, the unread is gone (REACTION REMOVED, R7).
 *   While another member's reaction remains it stays unread: the stored rows carry no rev to say which one was unseen.
 * An update that is not newer than `reactionRev` changes nothing (the store skips it too).
 */
export function diffReactions(me: string, s: MsgReactState, before: ReactRow[], after: ReactRow[], rev: number):
  { next: MsgReactState; effect: ReceiverEffect; added: ReactRow[]; removed: string[] } {
  if (rev <= s.reactionRev) return { next: s, effect: { unread: unreadOf(s), badgeDelta: 0, animate: false }, added: [], removed: [] };
  const base: MsgReactState = { ...s, reactionRev: rev };
  if (!s.mine) return { next: base, effect: { unread: false, badgeDelta: 0, animate: false }, added: [], removed: [] };

  const was = new Map(before.filter((r) => r.userId !== me).map((r) => [`${r.userId}\u0000${r.reactKey}`, r.count]));
  const others = after.filter((r) => r.userId !== me && r.count >= 1);
  const added = others.filter((r) => r.count > (was.get(`${r.userId}\u0000${r.reactKey}`) ?? 0));
  const reactorsNow = new Set(others.map((r) => r.userId));
  const removed = [...new Set(before.filter((r) => r.userId !== me && !reactorsNow.has(r.userId)).map((r) => r.userId))];

  let next = base;
  if (added.length > 0) next = { ...base, otherRev: rev };
  else if (removed.length > 0 && others.length === 0) next = { ...base, seenRev: Math.max(base.seenRev, base.otherRev) };
  return { next, effect: { unread: unreadOf(next), badgeDelta: delta(s, next), animate: false }, added, removed };
}

/**
 * `react_read` from another of my devices (or my own READ saved locally): everything up to `rev` is read, no animation.
 * A rev that is not above `seenRev` changes nothing; a read of an older rev leaves a newer reaction unread.
 */
export function applyReactRead(s: MsgReactState, rev: number): { next: MsgReactState; badgeDelta: -1 | 0 } {
  if (rev <= s.seenRev) return { next: s, badgeDelta: 0 };
  const next = { ...s, seenRev: rev };
  return { next, badgeDelta: delta(s, next) as -1 | 0 };
}
