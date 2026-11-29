import type { ReactEvent } from '@shared/domain/chat-domain';
import type { ChatViewEngineEvent, ChatViewMessage } from '@shared/domain/chat-view';
import type { WebChatSnapshot, WebAction } from '@shared/web-chat';

export interface WebChatApi {
  snapshot(convId?: number): Promise<WebChatSnapshot>;
  action(action: WebAction, convId?: number): Promise<WebChatSnapshot>;
  /** Every message the page holds, all conversations, unsliced. The same array until a message changes. */
  loaded(): readonly ChatViewMessage[];
  /** Marks a conversation read up to what this device has; absent where nothing keeps read state. */
  markRead?(convId: number): void;
  /** The tab became visible: the Worker's engine asks getDifference (spec §6.3 "back to front"). */
  front?(): void;
  /** "Load older" (G7): rows before `beforeSeq` join the page's view; `more` says older ones may remain. */
  older?(convId: number, beforeSeq: number): Promise<{ more: boolean }>;
  /** Upload progress as the Worker posts it; absent where nothing uploads. */
  onProgress?(cb: (p: { clientMsgId: string; done: number; total: number }) => void): () => void;
  /** v1/2: ENGINE_READY, its end, and each chat's unsent count; the latest ready is replayed to a new listener. */
  onEngine?(cb: (e: ChatViewEngineEvent) => void): () => void;
  /** v1/4: what the Worker's engine tells the page's reaction lane (ACK, saved set, caught up, my message ACKed). */
  onReact?(cb: (e: ReactEvent) => void): () => void;
}
