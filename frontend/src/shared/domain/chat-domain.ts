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

/** One member's count (≥ 1) of one react on a message; `message_reacts` (ERD) has no per-row rev. */
export interface ReactCount {
  userId: string;
  reactKey: string;
  count: number;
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
  /** A clear's hint: how many taps of mine on that emoji the sender counts (ACKed plus in flight). The server computes its own amount. */
  amount?: number;
}

/** What a state write kept: the message went to `rev` (the seq of its last applied log row), and `added` lists the emojis other members raised. */
export interface AppliedReact {
  conv: number;
  serverId: number;
  rev: number;
  added: string[];
  /** Clears in this write that asked for more than the rows held (clamped to 0): the observer's `react.clear_mismatch`. */
  mismatch?: number;
  /** The newest row this write applied removed a tap: an older unplayed add must not play after it. */
  cleared?: true;
}

/** One row of the react log (`GET /reacts/log`): who did what to which message. `seq` orders the rows of a chat; `at` is the commit time (ISO). */
export interface LogRow {
  seq: number;
  msg: number;
  user: string;
  key: string;
  op: 'add' | 'clear';
  /** A clear's server-computed amount; 1 for an add. */
  amount: number;
  at: string;
  /** Present only on rows from the device reading the log. */
  clientReactId?: string;
}

/**
 * One page of the log. OK: the rows after `since` in seq order, `lastSeq` the newest row of the chat, `logStartSeq` the oldest the
 * server still keeps (the prune moves it), `more` another page follows. RESYNC_REQUIRED: `since` is older than what the server
 * keeps, so rows between are gone: the device marks the chat stale and pulls from `logStartSeq - 1`. FORBIDDEN: not a member.
 */
export type LogPage =
  | { status: 'OK'; rows: LogRow[]; lastSeq: number; logStartSeq: number; more: boolean }
  | { status: 'RESYNC_REQUIRED'; since: number; logStartSeq: number; lastSeq: number }
  | { status: 'FORBIDDEN' };

/**
 * The answer to one REACT batch (REACT_ACK_BATCH). `ids` are the batch's client_react_ids. OK: the batch was decided, `seqs` has the
 * log seq of each applied op (the row the pull will bring) and `rejected` the ops that cannot apply (final, never resent). No counts
 * come with it. RATE_LIMITED / RETRY decided nothing: resend the same batch (after `retry_after_ms` for RATE_LIMITED).
 */
export type ReactAck =
  | { conv: number; ids: string[]; status: 'OK'; seqs: { clientReactId: string; seq: number }[]; rejected?: { client_react_id: string; code: string }[]; /** The core's clock, Unix ms, after the commit (observability only). */ server_ts?: number; /** The CS clock when it queued the ACK for the socket (observability only). */ ack_enqueued_ms?: number }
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

/** REACT_SIGNAL (S to C push, no counts, no message ids): this chat's reaction log is at `seq`; a receiver behind it pulls the log. */
export interface ReactSignal {
  type: 'REACT_SIGNAL';
  conv: number;
  seq: number;
  /** Long-pressed messages: the big effect plays on them once the pull applies them. */
  effects?: number[];
  /** The core's clock, Unix ms, after the newest change committed (observability only). */
  commit_ms?: number;
  /** The CS clock, Unix ms, when it queued the frame and when the writer wrote it to the socket (observability only; either may be absent). */
  enqueued_ms?: number;
  written_ms?: number;
}

export interface ReactPulledMessage {
  msg: number;
  rev: number;
  rows: ReactCount[];
  /** Operations from this device represented in the folded state, for reconciling the optimistic overlay. */
  ownOps?: { id: string; seq: number }[];
}

/**
 * What the chat process (Engine) tells the Page about reactions, in the order things happened: the answer to a REACT
 * batch (`ack`: saves nothing), a getDifference loop that ended caught up, my own message getting its server_id (the F7 gate
 * of taps on it opens), and the states a log pull stored (`reactsApplied`).
 */
export type ReactEvent =
  /** The batch's answer: it carries each op's log seq and saves nothing. */
  | { type: 'ack'; ack: ReactAck }
  | { type: 'caughtUp' }
  | { type: 'messageAcked'; clientMsgId: string; serverId: number }
  /**
   * v11: a log pull stored newer reaction states (a seq-ordered fold of the log rows). `added` lists the emojis whose count went up (empty for a clear: it
   * never plays) and `effect` is `big` when the REACT_SIGNAL for that seq said so (long press). The Page plays only what is added.
   * `cleared`: the newest row applied was a removal, so an older add still waiting to play is dropped.
   */
  | { type: 'reactsApplied'; applied: { conv: number; serverId: number; rev: number; added: string[]; effect?: 'big'; cleared?: true; /** Harness only: when the SIGNAL that caused this reached the chat process (Date.now()), for `ms_since_signal`. */ signalAt?: number }[] }
  /**
   * R4: a pull answer's states that are newer than what the device holds, sent before the store has written them, as the rows the
   * chat view draws (`rows`: what `reactViewRows` makes of the stored rows). The Page draws them under the rev rule (a state older
   * than the stored one never shows) until its own read of the store reaches that rev.
   */
  | { type: 'reactsPulled'; conv: number; msgs: ReactPulledMessage[] };

/** A message's reactions as stored: every member's counts and the seq of the last log row applied to them (`messages.reaction_rev`). */
export interface MessageReacts {
  rows: ReactCount[];
  reactionRev: number;
  /** The newest seq the receiver has played; absent reads as 0. */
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

/** A chat list row as the account service names it (the offline chat list keeps the last answer). `members` names everyone
 * who has been in it, for the reactions dialog; the offline list keeps them in the members table. */
export interface ConversationTitleRow { convId: number; kind: 'direct' | 'group'; title: string | null; peer: string | null; memberCount: number; members: MemberRecord[] }

export function conversationRecordOf(t: ConversationTitleRow, updatedAt: number): ConversationRecord {
  return { convId: t.convId, kind: t.kind, title: t.title, peerUser: null, peerName: t.peer, memberCount: t.memberCount, updatedAt };
}

export function conversationTitleOf(r: ConversationRecord, members: MemberRecord[] = []): ConversationTitleRow {
  return { convId: r.convId, kind: r.kind, title: r.title, peer: r.peerName, memberCount: r.memberCount, members };
}

/**
 * The seeded reacts (backend migrations 001: ids ...0001-0006, 007: ...0007-0026, 009: ...0027-0032): what the picker lists and the engine
 * knows until the device keeps a catalogue from the server. The first six are the picker's bar; the panel lists them all.
 */
export const SEEDED_REACTS = [
  { id: '00000000-0000-7000-8000-000000000001', key: 'like', label: 'Like', glyph: '👍' },
  { id: '00000000-0000-7000-8000-000000000002', key: 'heart', label: 'Heart', glyph: '❤️' },
  { id: '00000000-0000-7000-8000-000000000003', key: 'haha', label: 'Haha', glyph: '😆' },
  { id: '00000000-0000-7000-8000-000000000004', key: 'wow', label: 'Wow', glyph: '😮' },
  { id: '00000000-0000-7000-8000-000000000005', key: 'sad', label: 'Sad', glyph: '😢' },
  { id: '00000000-0000-7000-8000-000000000006', key: 'angry', label: 'Angry', glyph: '😠' },
  { id: '00000000-0000-7000-8000-000000000007', key: 'dislike', label: 'Dislike', glyph: '👎' },
  { id: '00000000-0000-7000-8000-000000000008', key: 'fire', label: 'Fire', glyph: '🔥' },
  { id: '00000000-0000-7000-8000-000000000009', key: 'adore', label: 'Adore', glyph: '🥰' },
  { id: '00000000-0000-7000-8000-000000000010', key: 'clap', label: 'Clap', glyph: '👏' },
  { id: '00000000-0000-7000-8000-000000000011', key: 'thinking', label: 'Thinking', glyph: '🤔' },
  { id: '00000000-0000-7000-8000-000000000012', key: 'mindblown', label: 'Mind blown', glyph: '🤯' },
  { id: '00000000-0000-7000-8000-000000000013', key: 'scream', label: 'Scream', glyph: '😱' },
  { id: '00000000-0000-7000-8000-000000000014', key: 'party', label: 'Party', glyph: '🎉' },
  { id: '00000000-0000-7000-8000-000000000015', key: 'vomit', label: 'Vomit', glyph: '🤮' },
  { id: '00000000-0000-7000-8000-000000000016', key: 'poo', label: 'Poo', glyph: '💩' },
  { id: '00000000-0000-7000-8000-000000000017', key: 'pray', label: 'Pray', glyph: '🙏' },
  { id: '00000000-0000-7000-8000-000000000018', key: 'ok', label: 'OK', glyph: '👌' },
  { id: '00000000-0000-7000-8000-000000000019', key: 'peace', label: 'Peace', glyph: '🕊️' },
  { id: '00000000-0000-7000-8000-000000000020', key: 'clown', label: 'Clown', glyph: '🤡' },
  { id: '00000000-0000-7000-8000-000000000021', key: 'yawn', label: 'Yawn', glyph: '🥱' },
  { id: '00000000-0000-7000-8000-000000000022', key: 'woozy', label: 'Woozy', glyph: '🥴' },
  { id: '00000000-0000-7000-8000-000000000023', key: 'loveeyes', label: 'Love eyes', glyph: '😍' },
  { id: '00000000-0000-7000-8000-000000000024', key: 'whale', label: 'Whale', glyph: '🐳' },
  { id: '00000000-0000-7000-8000-000000000025', key: 'heartfire', label: 'Heart on fire', glyph: '❤️‍🔥' },
  { id: '00000000-0000-7000-8000-000000000026', key: 'moon', label: 'Moon', glyph: '🌚' },
  { id: '00000000-0000-7000-8000-000000000027', key: 'kiss', label: 'Kiss', glyph: '😘' },
  { id: '00000000-0000-7000-8000-000000000028', key: 'pill', label: 'Pill', glyph: '💊' },
  { id: '00000000-0000-7000-8000-000000000029', key: 'seenoevil', label: 'See no evil', glyph: '🙈' },
  { id: '00000000-0000-7000-8000-000000000030', key: 'cool', label: 'Cool', glyph: '😎' },
  { id: '00000000-0000-7000-8000-000000000031', key: 'alien', label: 'Alien', glyph: '👾' },
  { id: '00000000-0000-7000-8000-000000000032', key: 'shrug', label: 'Shrug', glyph: '🤷‍♂️' },
] as const;

/** The files of a react version, by part (react asset sync): `idle` plays at rest, the rest are the picker / send / effect art. */
export const REACT_PART_NAMES = ['idle', 'hover', 'center', 'around', 'effect', 'activate'] as const;
export type ReactPartName = (typeof REACT_PART_NAMES)[number];

/** One part as the server lists it: `mediaId` is GET /media/<id>; the bytes must match `sha256` and `bytes`. */
export interface ReactPartRef {
  mediaId: string;
  sha256: string;
  bytes: number;
}

/** A part on the device: the server's reference plus `localPath` once the bytes are saved (absent = not downloaded yet). */
export interface ReactPart extends ReactPartRef {
  localPath?: string;
}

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
  /** The files of this version by part; a part's `localPath` is kept across an upsert of the same rev and dropped when the rev moves. */
  parts: Partial<Record<ReactPartName, ReactPart>>;
}

/** The catalogue row as the view shows it: a custom react's downloaded still (`media/<id>`) becomes its media id. */
export function reactViewOf(r: ReactRecord): { id: string; key: string; name: string; ownerId: string | null; rev: number; deleted: boolean; stillMediaId: string | null; parts: Partial<Record<ReactPartName, string>> } {
  const still = r.ownerId !== null && r.staticPath?.startsWith('media/') ? r.staticPath.slice('media/'.length) : null;
  const parts: Partial<Record<ReactPartName, string>> = {};
  for (const name of REACT_PART_NAMES) {
    const localPath = r.parts[name]?.localPath;
    if (localPath !== undefined) parts[name] = localPath;
  }
  return { id: r.reactId, key: r.reactKey, name: r.name, ownerId: r.ownerId, rev: r.rev, deleted: r.deleted, stillMediaId: still, parts };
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
