import type { StoredMessage } from '@shared/domain/chat-domain';
import type { OutboxEntry } from '../engine/persistence';
import type { ChatViewAttachment, ChatViewState } from '@shared/domain/chat-view';
import type { ChatEngine } from '../engine/chat-engine';

export type WebSessionEngine = Pick<ChatEngine, 'convs' | 'outbox' | 'submit' | 'retry'>;

export interface WebRequestRecord {
  id: string;
  convId: number;
  body: string;
}

/** Temporary, in-process state of one browser session; it dies with the bridge. */
export interface WebSessionMemory {
  messages: Map<string, StoredMessage>;
  requests: Map<string, WebRequestRecord>;
}

export interface WebSessionDeps {
  user: string;
  server: string;
  engine: WebSessionEngine;
  clock: { next(): string };
  memory: WebSessionMemory;
  /** Current connection phase and server node as reported by the transport adapter. */
  connection(): { state: ChatViewState; node: string | null };
  /** Releases the transport; the application calls it at most once. */
  stop(): void;
  /** How the page draws an attachment of this mime (`attachmentKind` from `@shared/media`). Without it every file is offered as a download, never drawn inline. */
  attachmentKind?(mime: string): ChatViewAttachment['kind'];
}

export type WebQueuedSend = Omit<OutboxEntry, 'state'>;
