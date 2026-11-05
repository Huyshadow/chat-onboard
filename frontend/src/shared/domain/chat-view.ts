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
  server: string | null;
  node: string | null;
  conversations: number[];
  messages: ChatViewMessage[];
}

export type ChatViewAction =
  | { type: 'configure'; user: string; server: string }
  | { type: 'send'; convId: number; body: string; requestKey: string }
  | { type: 'retry'; clientMsgId: string }
  | { type: 'signOut' };
