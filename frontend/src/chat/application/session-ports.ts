import type { FrameEngine } from './frames';
import type { OutboxAttachment } from '@shared/domain/chat-domain';
import type { ChatEngine, PeerReceipts } from './chat-engine';
import type { MessageSubmission } from './message-submission';

export interface SessionIdentity {
  user: string;
  device: string;
  servers: { host: string; port: number }[];
}

export type SelectedAttachment = Pick<OutboxAttachment, 'source' | 'name' | 'size' | 'mime'>;

export type SessionCommand =
  | { op: 'send'; convId: number; body: string; requestKey: string }
  | { op: 'attach'; convId: number; body: string; requestKey: string; file: SelectedAttachment }
  | { op: 'markRead'; convId: number }
  | { op: 'receipts'; convId: number }
  /** G7: opening a chat (`older` false) or scrolling to its top (`older`, before the oldest shown). */
  | { op: 'history'; convId: number; older: boolean; beforeSeq?: number }
  | { op: 'discard'; clientMsgId: string }
  | { op: 'retry'; clientMsgId: string }
  | { op: 'react'; convId: number; seq: number; reactId: string; effect?: 'big' }
  | { op: 'clearReacts'; convId: number; seq: number }
  | { op: 'markReactionPlayed'; convId: number; seq: number; rev: number };

export type SessionReply = { clientMsgId: string } | { readSeq: number } | { receipts: PeerReceipts | null } | { discarded: boolean } | { retried: boolean } | { reacted: boolean } | { played: boolean } | { loaded: number; more: boolean };

/** Owned session ports. No paths, URLs, transport client or persistence adapter types cross this boundary. */
export interface SessionResources {
  engine: Pick<ChatEngine, 'outbox' | 'convs' | 'notSaved' | 'markRead' | 'receipts' | 'discard' | 'retry'>;
  /** Multi-react (MR-1): tap a react on a message, clear my reacts on it, read what each message shows. */
  frames?: Pick<FrameEngine, 'tap' | 'clear' | 'reactsOf' | 'restore' | 'markPlayed'>;
  submission: MessageSubmission;
  knownRequest(requestKey: string): string | undefined;
  /** The request key a recent send of mine was minted for: the reverse of `knownRequest`. */
  requestOf?(clientMsgId: string): string | undefined;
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
