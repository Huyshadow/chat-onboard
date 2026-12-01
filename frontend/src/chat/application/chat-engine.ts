import type { ConvState, ReactAckItem, ReactEvent, ReactSaved, ReactTap, ReceiptRow, SyncPage } from '@shared/domain/chat-domain';
import type { OutboxEntry } from './persistence';
import type { Update } from './inbound-queue';
import type { HistoryPort } from './history-sync';
import type { SendQueueRow, SendState } from './send-queue';
import type { ReactsSaved } from './react-apply';

/** Output port: semantic commands, independent of frame numbers and JSON field names. */
export type ChatCommand =
  | { type: 'sendBatch'; convId: number; items: SendQueueRow[] }
  | { type: 'read'; convId: number; upTo: number }
  // One frame for many chats (at most DELIVERED_MAX_CHATS).
  | { type: 'delivered'; items: { convId: number; upTo: number }[] }
  // v1/4: the Page's REACT batch, relayed unchanged (≤ 12 taps of one chat, tap order, the same ids on a resend).
  | { type: 'react'; convId: number; items: ReactTap[] }
  // v1/5: the reactions of my messages I have read (≤ 50 per frame, one frame per 100 ms).
  | { type: 'reactRead'; items: { convId: number; serverId: number; rev: number }[] };

/** One member's progress in a conversation (ZL-M4): every message up to deliveredId is on a device of theirs, up to readId read at readAt (ms, null: never said). */
export interface Receipt {
  user: string;
  deliveredId: number;
  readId: number;
  readAt: number | null;
}

/** How far each other member of a conversation got: what the ticks under my last message say (G12). */
export interface PeerReceipts {
  members: { userId: string; deliveredId: number; readId: number; readAt: number | null }[];
}

/** Input port: values already validated and normalized by an outer adapter. */
export type AckItem = {
  clientMsgId: string;
  status: 'ok' | 'dup' | 'rejected';
  code?: string;
  serverMsgId?: string;
  serverId?: number;
  ts?: number;
  pts?: number;
  ptsCount?: number;
};

export type ChatEvent =
  | ({ type: 'receipt'; convId: number } & Receipt)
  // v7: where my READ landed in my own log; pts 0 means nothing moved.
  | { type: 'readAck'; convId: number; upTo: number; pts: number; ptsCount: number }
  | { type: 'ackBatch'; convId: number; items: AckItem[]; status?: 'rate_limited' | 'retry'; retryAfterMs?: number }
  // v1/4: the answer to my REACT batch, relayed unchanged to the Page's lane. It saves nothing (D1, R5).
  | { type: 'reactAck'; convId: number; items: ReactAckItem[]; status?: 'rate_limited' | 'retry'; retryAfterMs?: number }
  // v9: the answer to my REACT_READ: where each item's `react_read` landed in my log (pts 0: nothing was written).
  | { type: 'reactReadAck'; items: { convId: number; serverId: number; pts: number; ptsCount: number }[] }
  // v5: pushed updates of my log, in pts order (MSG_BATCH).
  | { type: 'msgBatch'; updates: Update[] }
  // v5: the server dropped pushes up to pts that it could not write; call getDifference from my own pts.
  | { type: 'syncNeeded'; pts: number };

export interface ChatEngineState {
  convs?: Map<number, ConvState>;
  /** Unsent rows. Those restored at start are crash-recovered: they wait for the first catch-up (spec §11 D3). */
  outbox?: Map<string, OutboxEntry>;
  /** The committed pts (account_store). */
  pts?: number;
  /** conv_id -> committed synced_id. */
  syncedIds?: Map<number, number>;
  /** The stored conv_receipts rows. */
  receipts?: ReceiptRow[];
}

/** One conversation of a too_far snapshot: its head and my read cursor (F6). */
/** `lastTs`: the last message's time (Unix ms); the prefetch ranks chats by it. */
export interface ConvHeadIn { convId: number; lastServerId: number; readId: number; lastTs?: number }

/** A getDifference page as the HTTP adapter hands it over (adapters/server/difference-api.ts). */
export interface DifferencePageIn {
  updates: Update[];
  pts: number;
  more: boolean;
  tooFar?: { pts: number; convs: ConvHeadIn[] };
  receipts: ({ convId: number } & Receipt)[];
}

/**
 * getDifference over HTTP. Rejections carry `kind` and `retryable` (the adapter's DifferenceError): `session_ended` ends
 * the session (G3), any other final kind stops catch-up.
 */
export interface DifferencePort extends Partial<HistoryPort> {
  getDifference(pts: number): Promise<DifferencePageIn | { retryAfterMs: number }>;
  /** Forgets a more=true page: for the fresh inbound queue a too_far snapshot starts. */
  reset(): void;
}

/** A too_far snapshot once it is saved (spec F6, D2): `cleared` lists the chats whose sent rows were dropped. */
export interface TooFarApplied { pts: number; convs: ConvHeadIn[]; cleared: number[] }

/** syncing until the first catch-up of a connection ends; storage_full (G10) and sync_failed stop catch-up for good. */
export type EnginePhase = 'syncing' | 'online' | 'storage_full' | 'sync_failed';

export type SendStage = 'saved' | 'transmit' | 'acked' | 'retry' | 'failed';
export interface SendStageFields {
  convId: number;
  attempt?: number;
  seq?: number;
  code?: string;
}

export interface ChatEngineDeps {
  user: string;
  device?: string;
  send(command: ChatCommand): void;
  /** Persist outbox + per-conv view (coalesced by the caller). A new text message is transmitted beside
   * this save, not after it; an attachment waits for it. A returned promise reports the outcome. */
  persistState(hash?: { clientMsgId: string; sha256: string }): unknown;
  /** Only once what it reports is saved: a received message is announced after its applyUpdates resolves. */
  changed(convId: number): void;
  phase(phase: EnginePhase): void;
  /** Retired sessions may drain accepted writes, but cannot apply their late outcomes. */
  isCurrent?(): boolean;
  /** Called with the server's clock from live frames only (HELLO_OK, ACK, MSG_BATCH): getDifference pages carry old timestamps. */
  observeServerTs?(ts: number): void;
  /** One call per step of a send, so a stuck message shows which step it is stuck in. */
  stage?(entry: OutboxEntry, stage: SendStage, fields: SendStageFields): void;
  /** `retryAfterMs`: how long a rate-limited chat is paused (the page's toast for a long wait). */
  sendState?(convId: number, status: { pending: number; sendState: SendState; retryAfterMs?: number }): void;
  schedule?(fn: () => void, ms: number): () => void;
  random?: () => number;
  now?(): number;
  /** One inbound page in ONE transaction: messages, synced_id, pts, the view columns and my read id. Must be idempotent. */
  applyUpdates(page: SyncPage): Promise<ReactSaved[] | void>;
  /** The getDifference client of the current connection; null while no HELLO_OK has named the HTTP base. */
  difference(): DifferencePort | null;
  /** HELLO_OK's server clock minus the device clock (F3), into account_store. */
  saveServerOffset?(offsetMs: number): Promise<void>;
  /** Every HELLO_OK as the engine hears it (ENGINE_READY waits for the first one, R11). */
  hello?(hello: { serverTs: number; lastClientMsgId?: string }): void;
  /** Other members' cursors (F2a), into conv_receipts. */
  saveReceipts?(rows: ReceiptRow[]): Promise<void>;
  /** G3: getDifference said the device session ended (HTTP 401). Queues are stopped, rows kept. */
  sessionEnded?(): void;
  /** The updates of a page that was just saved (the react path learns conversations and counts from them). */
  received?(updates: Update[]): void;
  /** A page committed new reaction sets (§8.8): the Page removes the +1 of the taps in them (D1). After the commit, before `changed`. */
  reactsSaved?(saved: ReactsSaved[]): void;
  /** v1/4: what else the Page's reaction lane hears: a REACT batch's ACK, a getDifference loop that ended caught up, my message's server_id. */
  react?(event: Extract<ReactEvent, { type: 'ack' | 'state' | 'caughtUp' | 'messageAcked' }>): void;
  /**
   * v1/5: my READ of a message's reactions, written at once (`reaction_seen_rev = max(old, rev)`, the badge recounted); the receiver
   * state after it, or null when the message is not stored. A store with no reactions may omit it.
   */
  markReactRead?(convId: number, serverId: number, rev: number): Promise<ReactSaved | null>;
  /** My messages of a chat with a reaction not read yet, with the rev to read (Mark all read). */
  unreadReacts?(convId: number): Promise<{ serverId: number; rev: number }[]>;
  /** too_far (F6, D2) was saved and a new getDifference loop runs from its pts: the cleared chats reload 50 per page. */
  tooFar?(applied: TooFarApplied): void;
}

/** What HELLO_OK tells a device about itself (v5, spec F3). */
export interface HelloInfo {
  /** The server's clock, unix ms: the offset the Page mints client_msg_ids with. */
  serverTs: number;
  /** The highest client_msg_id the server accepted from this device; absent if it never sent anything. */
  lastClientMsgId?: string;
}

export interface ChatEngine {
  convs: Map<number, ConvState>;
  outbox: Map<string, OutboxEntry>;
  onConnected(hello?: HelloInfo): void;
  onDisconnected(): void;
  handle(event: ChatEvent): void;
  /**
   * True once the message is admitted: a text message even when its save fails (it stays in memory, see notSaved).
   * Rejects with `StorageFull` when the store had no room for a new attachment, which is then dropped. `refused` runs
   * before the save that records the drop, so whatever the caller tied to the entry is released in that same save.
   */
  /**
   * `held` (v1/2 Task 9): the Page drew it before ENGINE_READY. Until the first catch-up of this engine ends it waits
   * with the crash-recovered rows and goes after them, in id order; new messages (not held) go at once (D3).
   */
  submit(entry: Omit<OutboxEntry, 'state'>, refused?: () => void, held?: boolean): Promise<boolean>;
  /** The message's outbox save failed and no later save has written it: it is only in memory (proposal cases 1, 3). */
  notSaved(clientMsgId: string): boolean;
  /** Uploading entries hold their conversation's queue, so a caption-less text sent after a photo lands after it. */
  uploaded(clientMsgId: string, mediaId: string): boolean | Promise<boolean>;
  uploadFailed(clientMsgId: string): boolean | Promise<boolean>;
  /** Drops a failed message from the outbox. Nothing else may be discarded: it could already be on the server. */
  discard(clientMsgId: string): boolean;
  /** Puts a failed message back in its queue: an attachment with no media id uploads again, anything else resends. */
  retry(clientMsgId: string): boolean;
  recordAttachmentHash(clientMsgId: string, sha256: string): Promise<boolean>;
  /**
   * v1/4: sends the Page's REACT batch as it is. False when the socket is not up: the lane's 10 s timer resends it with the
   * same ids. The engine keeps nothing of it (pending_reacts is the Page's, §8.5).
   */
  sendReacts(convId: number, items: ReactTap[]): boolean;
  markRead(convId: number): number;
  /**
   * C5 → C6 (spec 6.6): my READ of this message's reactions up to `rev`. Written at once on this device (so a restart or a
   * resend never replays it); REACT_READ goes out batched (100 ms, ≤ 50) and again after a reconnect until it is answered.
   */
  reactRead(convId: number, serverId: number, rev: number): Promise<boolean>;
  /** Mark all read: a READ for every message of the chat with a reaction not read yet. How many. */
  reactReadChat(convId: number): Promise<number>;
  /** The others' receipts in this conversation, null until the server has said (getDifference pages, RECEIPT frames). */
  receipts(convId: number): PeerReceipts | null;
  snapshot(): ChatEngineState;
  /** The committed pts: HELLO carries it. */
  readonly pts: number;
  /** The app came back to the front (window focus, tab visible): getDifference. */
  front(): void;
  sendStatus(convId: number): { pending: number; sendState: SendState };
}
