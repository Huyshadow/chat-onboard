import type { WebChatSnapshot, WebAction } from '@shared/web-chat';

export interface WebChatApi {
  snapshot(convId?: number): Promise<WebChatSnapshot>;
  action(action: WebAction, convId?: number): Promise<WebChatSnapshot>;
}
