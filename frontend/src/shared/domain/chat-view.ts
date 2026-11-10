/** Plain view values shared by the browser bridge and its renderer; schemas conform to them, never the reverse. */
export type ChatViewState = 'off' | 'offline' | 'connecting' | 'syncing' | 'online';

export interface ChatViewMessage {
  key: string;
  convId: number;
  seq: number | null;
  sender: string;
  body: string;
  ts: number;
  state: 'sent' | 'pending' | 'failed';
  attachment: string | null;
}

export interface ChatViewSnapshot {
  state: ChatViewState;
  user: string | null;
  /** The signed-in account's display name (the Node bridge sets it; the worker runtime has no accounts). */
  displayName?: string | null;
  server: string | null;
  node: string | null;
  /** The id of this device, which the chat header shows; null or absent until the runtime knows it. */
  device?: string | null;
  /** One line for the login screen: why the user is signed out ("Your session ended, ..."). */
  notice?: string | null;
  conversations: number[];
  messages: ChatViewMessage[];
}

export type ChatViewAction =
  | { type: 'configure'; user: string }
  | { type: 'send'; convId: number; body: string; requestKey: string }
  | { type: 'retry'; clientMsgId: string }
  | { type: 'signOut' };
