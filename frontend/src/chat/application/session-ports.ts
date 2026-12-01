import type { OutboxAttachment, ReactTap } from '@shared/domain/chat-domain';
import type { ChatEngine, PeerReceipts } from './chat-engine';

export interface SessionIdentity {
  user: string;
  device: string;
  servers: { host: string; port: number }[];
}

export type SelectedAttachment = Pick<OutboxAttachment, 'source' | 'name' | 'size' | 'mime'>;

export type SessionCommand =
  /**
   * v1/2: the Page minted `clientMsgId` (and `ts`, its value); the engine never mints or rewrites one. A retry of the
   * hand-over carries the same id. `held`: drawn before ENGINE_READY, so it goes after the crash-recovered rows.
   */
  | { op: 'send'; convId: number; body: string; clientMsgId: string; ts: number; held?: boolean }
  | { op: 'attach'; convId: number; body: string; clientMsgId: string; ts: number; file: SelectedAttachment }
  | { op: 'markRead'; convId: number }
  | { op: 'receipts'; convId: number }
  /** G7: opening a chat (`older` false) or scrolling to its top (`older`, before the oldest shown). */
  | { op: 'history'; convId: number; older: boolean; beforeSeq?: number }
  | { op: 'discard'; clientMsgId: string }
  | { op: 'retry'; clientMsgId: string }
  /** v1/4: the Page's REACT batch (≤ 12 taps of one chat, tap order); the engine relays it as it is. */
  | { op: 'reactBatch'; convId: number; items: ReactTap[] }
  | { op: 'markReactionPlayed'; convId: number; seq: number; rev: number };

export type SessionReply = { clientMsgId: string } | { readSeq: number } | { receipts: PeerReceipts | null } | { discarded: boolean } | { retried: boolean } | { sent: boolean } | { played: boolean } | { loaded: number; more: boolean };

/** Owned session ports. No paths, URLs, transport client or persistence adapter types cross this boundary. */
export interface SessionResources {
  engine: Pick<ChatEngine, 'outbox' | 'convs' | 'notSaved' | 'markRead' | 'receipts' | 'discard' | 'retry' | 'submit' | 'sendReacts'>;
  /** The author's pill played an unplayed tap through `rev` (spec 5.6): the device keeps it. A store with no reactions does nothing. */
  markReactionPlayed(convId: number, seq: number, rev: number): Promise<void>;
  connected(): boolean;
  mediaAvailable(): boolean;
  inspectAttachment(file: SelectedAttachment): Promise<OutboxAttachment | null>;
  kickAttachments(): void;
  resetAttachment(clientMsgId: string): void;
  start(): void;
  halt(): void;
  reconnect(): void;
  /** The app came back to the front: getDifference (spec §6.3 triggers). */
  front(): void;
  /** History paging (G7): the newest page when history_from is NULL, or (`older`) the page before it, 50 per page. */
  history?(convId: number, older: boolean, beforeSeq?: number): Promise<{ loaded: number; more: boolean }>;
  /** Settles after prior writes and their outcomes; false explicitly reports undurable work. */
  flush(): Promise<boolean>;
  dispose(): void;
}

export interface SessionDeps {
  open(identity: SessionIdentity, isCurrent: () => boolean): Promise<SessionResources>;
  schedule(fn: () => void, ms: number): () => void;
  state(state: 'offline' | 'unavailable'): void;
  failed(event: 'openFailed' | 'flushFailed' | 'runtimeFailed', error?: unknown, attempt?: number): void;
}
