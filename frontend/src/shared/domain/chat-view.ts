import type { ReactOpWire, ReactPartName } from './chat-domain';

// The plain values of the reaction lane's hand-over with the chat process: the renderer's application imports them from here.
export type { ReactAck, ReactEvent, ReactOpWire, ReactView } from './chat-domain';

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
  /** The message's reacts (multi-react): every member's taps per react, as the database has them (the Page adds its overlay). */
  reacts?: ChatViewReacts;
  /** The seq of the last react log row applied to this message (`reaction_rev`), when above 0: my +1 overlay goes once its ACK seq is reached (D1). */
  reactionRev?: number;
  /**
   * The composer's key for a send of mine, while the Worker still remembers it: the bubble drawn on Send, its saved
   * row and its sent row all carry it, so the page keeps one row for them instead of swapping it under the reader.
   */
  requestKey?: string;
}

/** The newest reaction by someone else on a message of mine in a chat: when (ms), who, and which react (its key). */
export interface ReactLast {
  at: number;
  by: string;
  emoji: string;
}

/**
 * What a message's reacts show: each member's count per react key, with my unanswered taps already added.
 * pending: some of my taps are on their way; failed: my last op here was refused.
 */
export interface ChatViewReacts {
  rows: { userId: string; reactKey: string; count: number }[];
  pending: boolean;
  failed: boolean;
  /** A8: a tap of mine kept from before a restart is not in the database yet and is being resent: "sending…", no +1. */
  sending?: boolean;
  /**
   * The newest tap by another member this device has not played yet (spec 5.6): the author's page plays it once when
   * the pill is seen, then sends `markReactionPlayed`. Absent or null: nothing to play (history, or already played).
   */
  unplayed?: { reactKey: string; rev: number; effect?: 'big'; /** Date.now() when the page learned it (RECEIVE_PLAY_TTL_MS); absent = never expires. */ at?: number } | null;
}

/** One other member's progress (G12): every message up to `deliveredId` is on a device of theirs, up to `readId` read at `readAt` (ms; null: never said). */
export interface ChatViewMember {
  userId: string;
  deliveredId: number;
  readId: number;
  readAt: number | null;
}

/** How far each other member of a conversation got: what the ticks under my last message say. */
export interface ChatViewReceipts {
  members: ChatViewMember[];
}

/**
 * The receipts of `next` over `prev`: per member, delivered and read only go up (a read implies delivered), so an
 * older snapshot arriving late never takes a tick back. A member missing from `next` stays as it was.
 */
export function mergeReceipts(prev: ChatViewReceipts | null | undefined, next: ChatViewReceipts | null | undefined): ChatViewReceipts | null {
  if (!next) return prev ?? null;
  if (!prev) return next;
  const byUser = new Map(prev.members.map((m) => [m.userId, m]));
  for (const m of next.members) {
    const old = byUser.get(m.userId);
    const readId = Math.max(old?.readId ?? 0, m.readId);
    byUser.set(m.userId, {
      userId: m.userId,
      deliveredId: Math.max(old?.deliveredId ?? 0, m.deliveredId, readId),
      readId,
      readAt: old && m.readId <= old.readId ? old.readAt : (m.readAt ?? old?.readAt ?? null),
    });
  }
  return { members: [...byUser.values()].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0)) };
}

/**
 * One react of the stored catalogue (v1: GET /reacts, spec §6.5), as the picker lists and the pill draws it. `ownerId`
 * null = builtin (drawn from the bundled assets by key). A custom react draws `stillMediaId` once its still is
 * downloaded; null = not yet, a placeholder. `deleted` hides it in the picker; old messages still draw it.
 */
export interface ChatViewReact {
  id: string;
  key: string;
  name: string;
  ownerId: string | null;
  rev: number;
  deleted: boolean;
  stillMediaId: string | null;
  /**
   * The parts of this react that are on the device, by name, as their `localPath` (`r/<sha256>`, or `bundled:<key>/<part>` for a
   * file this build carries). A part not listed is not downloaded: the pill draws the placeholder / the still and plays nothing.
   */
  parts?: Partial<Record<ReactPartName, string>>;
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
  /** v12: the newest reaction by someone else on a message of mine, by conversation id: the chat list's reaction line and time. */
  reactLast?: Record<string, ReactLast>;
  /** The react catalogue this device keeps, ordered by id; absent until the store has one (the picker then shows the seeded six). */
  reacts?: ChatViewReact[];
  /** v1/5: my custom react uploads still in flight or rejected; absent until the store has been read. */
  reactUploads?: ChatViewReactUpload[];
}

/** What the page's send path hears from the engine (v1/2): ENGINE_READY, its end, and each chat's unsent count. */
export type ChatViewEngineEvent =
  | { type: 'ready'; last: number; serverOffset: number; unsent: { clientMsgId: string; convId: number; status: 'pending' | 'uploading' | 'failed' }[] }
  | { type: 'gone' }
  | { type: 'sendState'; convId: number; pending: number; sendState?: 'idle' | 'sending' | 'waiting_network' | 'rate_limited' | 'retrying'; retryAfterMs?: number };

export type ChatViewAction =
  | { type: 'configure'; user: string }
  /** v1/2: the Page minted `clientMsgId` (ts is its value); a retry carries the same one. `held`: drawn before ENGINE_READY. */
  | { type: 'send'; convId: number; body: string; clientMsgId: string; ts: number; held?: boolean }
  /** `body` is the caption and may be empty. The `File` crosses to the Worker by structured clone. */
  | { type: 'sendFile'; convId: number; body: string; clientMsgId: string; ts: number; file: File }
  | { type: 'retry'; clientMsgId: string }
  | { type: 'discard'; clientMsgId: string }
  /** One REACT batch of the Page's sender lane (every merged op of one chat, tap order, ids and content kept on a resend). */
  | { type: 'reactBatch'; convId: number; ops: ReactOpWire[] }
  /** What the Page shows (open chats and the messages in view): the receiver pulls their reactions by rev. */
  | { type: 'reactView'; active: number | null; open: number[]; visible: Record<number, number[]> }
  /** The priority pull of a reconnect or app start: settles when it is done (the sender lane resends after it). */
  | { type: 'reactPull' }
  /** The author saw the pill and its unplayed tap played (or could not): no play again until a newer tap. */
  | { type: 'markReactionPlayed'; convId: number; seq: number; rev: number }
  /** v1/5: a custom react from a picked file (SVG / Lottie JSON ≤ 10 MB) with its rendered still PNG. */
  | { type: 'reactUpload'; file: File; name: string; still?: File; replacesKey?: string }
  /** A rejected upload the user dismisses. */
  | { type: 'reactDismiss'; uploadId: string }
  /** Deletes a custom react of mine (it still draws on old messages). */
  | { type: 'reactDelete'; reactKey: string }
  | { type: 'signOut' };

/** One custom react upload of mine (ERD react_uploads) as the page lists it, newest first. */
export interface ChatViewReactUpload {
  uploadId: string;
  name: string;
  status: 'uploading' | 'processing' | 'rejected';
  error: string | null;
}
