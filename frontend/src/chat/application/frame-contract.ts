/** The member's device behind an op: dedupe is per (user, device, op id). */
export interface Actor {
  userId: string;
  deviceId: string;
}

/** One member's count of one react on a message, as shown. */
export interface ReactRow {
  userId: string;
  reactKey: string;
  count: number;
}

/**
 * A message's reacts as this device shows them: every member's confirmed counts, with this user's own taps that
 * are not answered yet already added (pending). `failed`: my last op on the message was refused.
 */
export interface ReactsView {
  rows: ReactRow[];
  revision: number;
  pending: boolean;
  failed: boolean;
  // The newest tap by another member not played yet on this device (spec 5.6); null until the message's stored
  // played revision is known. The page plays it once when the pill is seen, then calls markPlayed.
  unplayed: { reactKey: string; rev: number; effect?: 'big' } | null;
}

export interface ReactsChange {
  convId: string;
  messageSeq: number;
  view: ReactsView;
}

export interface HarnessStats {
  wireFrames: number;
  // Plays started on arrival (live or catch-up) for reacts this device did not tap. Must stay 0: a receiver plays
  // only when the pill is seen (`ReactsView.unplayed` + `markPlayed`), at most once per unread period.
  playCalls: number;
  // Ops not answered yet: the one in flight and the queued ones.
  outboxSize: number;
  // The minimum event cursor over the conversations the app syncs (E2EBootstrap.conversations). With one
  // conversation that is its cursor; after catch-up it equals that conversation's server high-water mark.
  eventCursor: number;
}

export interface ReactionHarnessClient {
  // Resolves once the socket is connected and the app has caught up on every conversation in
  // E2EBootstrap.conversations (cursor at the server high-water mark at that time).
  ready(): Promise<void>;
  /** One tap: +1 of the react (a catalogue react id) for me on the message. `big`: a long press. */
  tap(convId: string, messageSeq: number, reactId: string, effect?: 'big'): void;
  /** Removes all of my reacts on the message. */
  clear(convId: string, messageSeq: number): void;
  reactsOf(convId: string, messageSeq: number): ReactsView | null;
  /** The pill was seen and its unplayed tap played through `rev`: no play again until a newer tap by another member. */
  markPlayed(convId: string, messageSeq: number, rev: number): void;
  onReactsChange(l: (c: ReactsChange) => void): () => void;
  setOnline(online: boolean): Promise<void>;
  reload(): Promise<void>;
  quiesce(): Promise<void>;
  stats(): HarnessStats;
}

// Read by the app from window.__REACTION_E2E__.
export interface E2EBootstrap {
  serverUrl: string;
  assetBaseUrl: string;
  userId: string;
  deviceId: string;
  // The conversations the app syncs, and exactly those. The wire protocol has no frame announcing which
  // conversations exist, so a client that connects and goes offline at once could never learn them otherwise.
  conversations: string[];
}

export const KR1 = {
  fpsMin: 50,
  fpsWindowShare: 0.95,
  longTaskMs: 50,
  spamTapsPerSec: 20,
  spamSeconds: 10,
  spamMaxReqPerSec: 2,
  convergenceP95Ms: 1000,
  convergenceReactions: 200,
  latencyOneWayMs: 50,
  latencyJitterMs: 25,
  offlinePeerChanges: 50,
  offlineLocalOps: 5,
  dalWrites: 1000,
  frameOpThrottleMs: 600,
  // Most taps one op may carry (server domain/reaction MaxDelta). Taps are unlimited (PO, 16 Nov 2026): more taps
  // than this while a request is in flight go into the next op.
  maxDelta: 1000,
} as const;

// Wire types: ids, bigints and counts are decimal strings.
export interface ReactAddOp {
  schema_version: 1;
  type: 'REACT_ADD';
  op_id: string;
  conversation_id: string;
  message_seq: string;
  react_id: string;
  delta: string;
  // A long press among the op's taps: the message author's pill plays the big play. Left out for clicks.
  effect?: 'big';
}

export interface ReactClearOp {
  schema_version: 1;
  type: 'REACT_CLEAR';
  op_id: string;
  conversation_id: string;
  message_seq: string;
}

export type WireOp = ReactAddOp | ReactClearOp;

/** The sender's ABSOLUTE count of the react after the op (0 and no react for a clear), and the message's revision. */
export interface AckFrame {
  schema_version: 1;
  type: 'ACK';
  op_id: string;
  outcome: 'APPLIED' | 'NOOP';
  conversation_id: string;
  message_seq: string;
  event_seq: string;
  react_key: string | null;
  count: string;
  revision: string;
}

export type RejectCode = 'ID_REUSE' | 'FORBIDDEN' | 'UNKNOWN_MESSAGE' | 'UNKNOWN_FRAME' | 'RATE_LIMITED';

/** Nothing was written. It never carries reaction data: the sender may not be a member. */
export interface RejectFrame {
  schema_version: 1;
  type: 'REJECT';
  op_id: string;
  code: RejectCode;
  // RATE_LIMITED only: how long to wait before sending again.
  retry_after_ms?: number;
}

export interface ServerEvent {
  schema_version: 1;
  type: 'EVENT';
  conversation_id: string;
  event_seq: string;
  kind: 'message_created' | 'reaction_added' | 'reactions_cleared';
  message_seq: string;
  actor_user_id: string;
  actor_device_id: string;
  op_id: string;
  react_key: string | null;
  count: string;
  revision: string;
  is_noop: boolean;
  // 'big': the op was (or held) a long press. Older servers leave it out.
  effect?: 'big';
}

export type ServerFrame = AckFrame | RejectFrame | ServerEvent;
