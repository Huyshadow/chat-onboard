import type { FrameEngine } from './frames';
import type { OutboxAttachment } from '@shared/domain/chat-domain';
import type { ChatEngine } from './chat-engine';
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
  | { op: 'discard'; clientMsgId: string }
  | { op: 'retry'; clientMsgId: string }
  | { op: 'frame'; convId: number; seq: number; frameId: string | null };

export type SessionReply = { clientMsgId: string } | { readSeq: number } | { discarded: boolean } | { retried: boolean } | { framed: boolean };

/** Owned session ports. No paths, URLs, transport client or persistence adapter types cross this boundary. */
export interface SessionResources {
  engine: Pick<ChatEngine, 'outbox' | 'notSaved' | 'markRead' | 'discard' | 'retry'>;
  /** Reaction Framing (RF-1): pick or remove a message's frame, read what each message shows. */
  frames?: Pick<FrameEngine, 'select' | 'remove' | 'frameOf'>;
  submission: MessageSubmission;
  knownRequest(requestKey: string): string | undefined;
  connected(): boolean;
  mediaAvailable(): boolean;
  inspectAttachment(file: SelectedAttachment): Promise<OutboxAttachment | null>;
  kickAttachments(): void;
  resetAttachment(clientMsgId: string): void;
  start(): void;
  halt(): void;
  reconnect(): void;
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
