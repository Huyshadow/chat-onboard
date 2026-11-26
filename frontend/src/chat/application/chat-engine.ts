import type { ConvState, OutboxEntry, StoredMessage } from '@shared/domain/chat-domain';
import type { Update } from './inbound-queue';

/** Output port: semantic commands, independent of frame numbers and JSON field names. */
export type ChatCommand =
  | { type: 'inbox' }
  | { type: 'sync'; convId: number; fromSeq: number }
  | { type: 'send'; convId: number; clientMsgId: string; body: string; attachment?: { mediaId: string; name: string }; devSeq: number; inc: string }
  | { type: 'read'; convId: number; upToSeq: number }
  | { type: 'delivered'; convId: number; upToSeq: number };

/** One member's progress in a conversation (ZL-M4): every message up to deliveredSeq is on a device of theirs. */
export interface Receipt {
  user: string;
  deliveredSeq: number;
  readSeq: number;
}

/** How far the other members of a conversation got, the furthest of them: what the status under my last message says. */
export interface PeerReceipts {
  deliveredSeq: number;
  readSeq: number;
}

/** Input port: values already validated and normalized by an outer adapter. */
export type ChatEvent =
  | { type: 'inbox'; items: { convId: number; lastSeq: number; readSeq: number }[] }
  | { type: 'history'; convId: number; fromSeq?: number; messages: StoredMessage[]; receipts?: Receipt[] }
  | ({ type: 'receipt'; convId: number } & Receipt)
  | { type: 'message'; message: StoredMessage }
  // pts/ptsCount (v5): where the message landed in my own update log; the sending device gets no push of it.
  | { type: 'accepted'; convId: number; clientMsgId: string; serverMsgId: string; seq: number; ts: number; pts?: number; ptsCount?: number }
  // v5: pushed updates of my log, in pts order (MSG_BATCH).
  | { type: 'msgBatch'; updates: Update[] }
  // v5: the server dropped pushes up to pts that it could not write; call getDifference from my own pts.
  | { type: 'syncNeeded'; pts: number }
  | { type: 'sendRejected'; clientMsgId: string; retryable: boolean; retryAfterMs?: number }
  | { type: 'catchUpRejected'; convId?: number; retryable: boolean };

export interface ChatEngineState {
  convs?: Map<number, ConvState>;
  outbox?: Map<string, OutboxEntry>;
}

export type SendStage = 'saved' | 'transmit' | 'acked' | 'retry' | 'failed';
export interface SendStageFields {
  convId: number;
  attempt?: number;
  seq?: number;
}

export interface ChatEngineDeps {
  historyPageSize: number;
  /** Messages of one conversation in flight at once (parallel send, ordered by dev_seq). Default 8; 1 is one at a time. */
  sendWindow?: number;
  user: string;
  send(command: ChatCommand): void;
  /** Durable append of one message, queued in order; SYNC from the rebuilt cursor repairs a lost append. */
  persistMessage(message: StoredMessage): void;
  /** Persist outbox + per-conv read/last seqs (coalesced by the caller). A new text message is transmitted beside
   * this save, not after it; an attachment waits for it. A returned promise reports the outcome. */
  persistState(hash?: { clientMsgId: string; sha256: string }): unknown;
  changed(convId: number): void;
  phase(phase: 'syncing' | 'online'): void;
  /** Retired sessions may drain accepted writes, but cannot apply their late outcomes. */
  isCurrent?(): boolean;
  /** Called with the server's clock from live frames only: SYNC pages carry old timestamps. */
  observeServerTs?(ts: number): void;
  /** One call per step of a send, so a stuck message shows which step it is stuck in. */
  stage?(entry: OutboxEntry, stage: SendStage, fields: SendStageFields): void;
  /** The server's Log has no fromSeq..toSeq: the cursor moved past them. */
  skipped?(convId: number, fromSeq: number, toSeq: number): void;
  schedule?(fn: () => void, ms: number): () => void;
  random?: () => number;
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
  queueSend(entry: Omit<OutboxEntry, 'state'>, refused?: () => void): Promise<boolean>;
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
  markRead(convId: number): number;
  /**
   * The others' receipts in this conversation, null until the server has said. Receipts live in memory only: the
   * first call asks for them, and each reconnect asks again for every conversation asked about before.
   */
  receipts(convId: number): PeerReceipts | null;
  snapshot(): ChatEngineState;
  recoverCursor(convId: number, cursor: number): void;
}
