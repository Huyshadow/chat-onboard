/** Plain view values shared by the browser bridge and its renderer; schemas conform to them, never the reverse. */
export type ChatViewState = 'off' | 'offline' | 'connecting' | 'syncing' | 'online';

/** An attachment as the page draws it; the same shape as the desktop's `ChatAttachment`. `kind` comes from the mime. */
export interface ChatViewAttachment {
  mediaId: string | null;
  name: string;
  size: number;
  kind: 'image' | 'video' | 'file';
}

export interface ChatViewMessage {
  key: string;
  convId: number;
  seq: number | null;
  sender: string;
  body: string;
  ts: number;
  state: 'sent' | 'uploading' | 'pending' | 'failed';
  /** `mediaId` is null while the file is still uploading. */
  attachment: ChatViewAttachment | null;
  /** The message's reacts (multi-react): every member's taps per react, as this device shows them. */
  reacts?: ChatViewReacts;
  /**
   * The composer's key for a send of mine, while the Worker still remembers it: the bubble drawn on Send, its saved
   * row and its sent row all carry it, so the page keeps one row for them instead of swapping it under the reader.
   */
  requestKey?: string;
}

/**
 * What a message's reacts show: each member's count per react key, with my unanswered taps already added.
 * pending: some of my taps are on their way; failed: my last op here was refused.
 */
export interface ChatViewReacts {
  rows: { userId: string; reactKey: string; count: number }[];
  pending: boolean;
  failed: boolean;
  /**
   * The newest tap by another member this device has not played yet (spec 5.6): the author's page plays it once when
   * the pill is seen, then sends `markReactionPlayed`. Absent or null: nothing to play (history, or already played).
   */
  unplayed?: { reactKey: string; rev: number; effect?: 'big' } | null;
}

/** How far the other members of a conversation got, the furthest of them: what the status under my last message says. */
export interface ChatViewReceipts {
  deliveredSeq: number;
  readSeq: number;
}

/** One react of the stored catalogue (REACTS_RESULT), as the picker lists it. */
export interface ChatViewReact {
  id: string;
  key: string;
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
  /** The shown conversation's receipts (a snapshot for one conversation only); null or absent until the server has said. */
  receipts?: ChatViewReceipts | null;
  /** Unread messages by conversation id (JSON object keys), only the ones above zero: last seq minus read seq, as the
   * desktop counts them. Absent where the runtime keeps no read state. */
  unread?: Record<string, number>;
  /** The react catalogue this device keeps, ordered by id; absent until the store has one (the picker then shows the seeded six). */
  reacts?: ChatViewReact[];
}

/** What the page's send path hears from the engine (v1/2): ENGINE_READY, its end, and each chat's unsent count. */
export type ChatViewEngineEvent =
  | { type: 'ready'; last: number; serverOffset: number; unsent: { clientMsgId: string; convId: number; status: 'pending' | 'uploading' | 'failed' }[] }
  | { type: 'gone' }
  | { type: 'sendState'; convId: number; pending: number };

export type ChatViewAction =
  | { type: 'configure'; user: string }
  /** v1/2: the Page minted `clientMsgId` (ts is its value); a retry carries the same one. `held`: drawn before ENGINE_READY. */
  | { type: 'send'; convId: number; body: string; clientMsgId: string; ts: number; held?: boolean }
  /** `body` is the caption and may be empty. The `File` crosses to the Worker by structured clone. */
  | { type: 'sendFile'; convId: number; body: string; clientMsgId: string; ts: number; file: File }
  | { type: 'retry'; clientMsgId: string }
  | { type: 'discard'; clientMsgId: string }
  /** `effect: 'big'`: a long press, so the message author's pill plays the big play too. */
  | { type: 'react'; convId: number; seq: number; reactId: string; effect?: 'big' }
  | { type: 'clearReacts'; convId: number; seq: number }
  /** The author saw the pill and its unplayed tap played (or could not): no play again until a newer tap. */
  | { type: 'markReactionPlayed'; convId: number; seq: number; rev: number }
  | { type: 'signOut' };
