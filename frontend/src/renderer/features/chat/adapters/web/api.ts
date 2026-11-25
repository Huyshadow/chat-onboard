import type { ChatViewMessage } from '@shared/domain/chat-view';
import type { WebChatSnapshot, WebAction } from '@shared/web-chat';

export interface WebChatApi {
  snapshot(convId?: number): Promise<WebChatSnapshot>;
  action(action: WebAction, convId?: number): Promise<WebChatSnapshot>;
  /** The clientMsgId a text send is drawn and sent with, minted by the Worker before the page draws it. */
  newId(): Promise<string>;
  /** A text send; `clientMsgId` is the id it went under, a new one if the Worker no longer knew the one asked for. */
  send(action: Extract<WebAction, { type: 'send' }>, convId?: number): Promise<{ snapshot: WebChatSnapshot; clientMsgId: string }>;
  /** Every message the page holds, all conversations, unsliced. The same array until a message changes. */
  loaded(): readonly ChatViewMessage[];
  /** Marks a conversation read up to what this device has; absent where nothing keeps read state. */
  markRead?(convId: number): void;
  /** Upload progress as the Worker posts it; absent where nothing uploads. */
  onProgress?(cb: (p: { clientMsgId: string; done: number; total: number }) => void): () => void;
}
