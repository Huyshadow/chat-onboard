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
}

/** A reaction set the store kept (a message row carried it): the engine re-reads that chat after the commit. */
export interface ReactSaved {
  convId: number;
  serverId: number;
  rev: number;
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
  /** My own taps per emoji in `mine`. Absent from an older server: each of mine then counts 1. */
  mine_counts?: Record<string, number>;
}

/** One entry of a pulled message's `who` list (only on my own messages): who reacted with what, how many taps, and when (ISO time). */
export interface PulledWho {
  user: string;
  emoji: string;
  /** Absent from an older server: the entry then counts 1. */
  count?: number;
  reacted_at: string;
}

/** One message's reaction state as `POST /reacts/pull` answers it (a REACT_ACK_BATCH `msgs` item plus the optional `who`). */
export interface PulledMsg {
  msg: number;
  rev: number;
  counts: Record<string, number>;
  mine: string[];
  mine_counts?: Record<string, number>;
  who?: PulledWho[];
}

/** What a state write kept: the message went to `rev`, and `added` lists the emojis whose count went up (empty for a clear). */
export interface AppliedReact {
  conv: number;
  serverId: number;
  rev: number;
  added: string[];
}

/** The newest reaction by somebody else on a message of mine in a chat (a pull answer's `latest_on_mine`). */
export interface LatestOnMine {
  msg: number;
  user: string;
  emoji: string;
  reacted_at: string;
}

/**
 * The answer to one REACT batch (REACT_ACK_BATCH). `ids` are the batch's client_react_ids. OK: the batch was decided,
 * `msgs` has one state per message and `rejected` the ops that cannot apply (final, never resent). RATE_LIMITED / RETRY
 * decided nothing: resend the same batch (after `retry_after_ms` for RATE_LIMITED).
 */
export type ReactAck =
  | { conv: number; ids: string[]; status: 'OK'; msgs: ReactMsgState[]; rejected?: { client_react_id: string; code: string }[]; /** The core's clock, Unix ms, after the commit (observability only). */ server_ts?: number }
  | { conv: number; ids: string[]; status: 'RATE_LIMITED'; retry_after_ms: number }
  | { conv: number; ids: string[]; status: 'RETRY' };

/**
 * What the Page shows, for the receiver's pulls: the chat on screen, the chats that are open (a window shows one), and the
 * message ids of each that are in view (at most 200 per chat, the newest first when there are more).
 */
export interface ReactView {
  active: number | null;
  open: number[];
  visible: Record<number, number[]>;
}

/** One chat of a `POST /reacts/pull`: the messages this device holds with the rev it holds them at (0: none), and the variant's extras. */
export interface PullChatReq {
  conv: number;
  /** The chat is on screen. */
  active?: boolean;
  /** A delta: the `synced_at` of this chat's last sync (the server also returns every message changed since). */
  since?: string;
  /** A snapshot: how many of the newest messages to look at (at most 200). */
  max?: number;
  /** Continue after this message under the initial page's server clock. */
  after?: number;
  anchor?: string;
  msgs: { msg: number; rev: number }[];
}

export interface PullReq {
  queue?: 'priority' | 'background' | 'scheduled';
  mode?: 'snapshot';
  chats: PullChatReq[];
}

export type PulledChat =
  | { conv: number; msgs: PulledMsg[]; latest_on_mine?: LatestOnMine; next_after?: number }
  | { conv: number; status: 'LOG_EXPIRED' | 'FORBIDDEN' };

export interface PullRes {
  status: 'OK';
  /** The server's time read before the data: the chat's next `since`. */
  synced_at: string;
  chats: PulledChat[];
}

/** REACT_SIGNAL (S to C push, no counts): these messages' reactions changed; the receiver pulls them by rev. */
export interface ReactSignal {
  type: 'REACT_SIGNAL';
  conv: number;
  /** `commit_ms`: the core's clock, Unix ms, after that rev committed (observability only). */
  msgs: { msg: number; rev: number; by: string; effect?: 'big'; commit_ms?: number }[];
}

/**
 * What the chat process (Engine) tells the Page about reactions, in the order things happened: the answer to a REACT
 * batch (`ack`: saves nothing), a getDifference loop that ended caught up, my own message getting its server_id (the F7 gate
 * of taps on it opens), and the states a pull stored (`reactsApplied`).
 */
export type ReactEvent =
  /** The batch's answer. `applied`: per message of an OK ack, whether its state was newer than the store's (false: a newer pull already held it). */
  | { type: 'ack'; ack: ReactAck; applied?: { msg: number; applied: boolean }[] }
  | { type: 'caughtUp' }
  | { type: 'messageAcked'; clientMsgId: string; serverId: number }
  /**
   * v10: a pull (or an ACK of a pull) stored newer reaction states. `added` lists the emojis whose count went up (empty for a clear: it
   * never plays) and `effect` is `big` when the REACT_SIGNAL for that rev said so (long press). The Page plays only what is added.
   */
  | { type: 'reactsApplied'; applied: { conv: number; serverId: number; rev: number; added: string[]; effect?: 'big' }[] }
  /**
   * R4: a pull answer's states that are newer than what the device holds, sent before the store has written them, as the rows the
   * chat view draws (`rows`: what `reactViewRows` makes of the stored rows). The Page draws them under the rev rule (a state older
   * than the stored one never shows) until its own read of the store reaches that rev.
   */
  | { type: 'reactsPulled'; conv: number; msgs: { msg: number; rev: number; rows: ReactCount[] }[] };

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
