/** The member's device behind an op: dedupe is per (user, device, op id). */
export interface Actor {
  userId: string;
  deviceId: string;
}

export type FrameStatus = 'pending' | 'confirmed' | 'failed';

export interface FrameView {
  frameId: string | null;
  revision: number;
  status: FrameStatus;
}

export interface FrameChange {
  convId: string;
  messageSeq: number;
  view: FrameView;
}

export interface HarnessStats {
  wireFrames: number;
  // Animation plays started for frames this device did not just select locally (received live, caught up,
  // or loaded from history). Must stay 0; plays for the user's own click are not counted.
  playCalls: number;
  outboxSize: number;
  // The minimum event cursor over the conversations the app syncs (E2EBootstrap.conversations). With one
  // conversation that is its cursor; after catch-up it equals that conversation's server high-water mark.
  eventCursor: number;
}

export interface ReactionHarnessClient {
  // Resolves once the socket is connected and the app has caught up on every conversation in
  // E2EBootstrap.conversations (cursor at the server high-water mark at that time).
  ready(): Promise<void>;
  select(convId: string, messageSeq: number, frameId: string): void;
  remove(convId: string, messageSeq: number): void;
  frameOf(convId: string, messageSeq: number): FrameView | null;
  onFrameChange(l: (c: FrameChange) => void): () => void;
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
} as const;

// Wire types: ids and bigints are decimal strings.
export interface FrameSelectOp {
  schema_version: 1;
  type: 'FRAME_SELECT';
  op_id: string;
  conversation_id: string;
  message_seq: string;
  frame_asset_id: string;
  base_revision: string;
}

export interface FrameRemoveOp {
  schema_version: 1;
  type: 'FRAME_REMOVE';
  op_id: string;
  conversation_id: string;
  message_seq: string;
  base_revision: string;
}

export type WireOp = FrameSelectOp | FrameRemoveOp;

export interface AckFrame {
  schema_version: 1;
  type: 'ACK';
  op_id: string;
  outcome: 'APPLIED' | 'NOOP';
  conversation_id: string;
  message_seq: string;
  event_seq: string;
  frame_asset_id: string | null;
  frame_revision: string;
}

export type RejectCode = 'CONFLICT' | 'ID_REUSE' | 'FORBIDDEN' | 'UNKNOWN_MESSAGE' | 'UNKNOWN_FRAME';

export interface RejectFrame {
  schema_version: 1;
  type: 'REJECT';
  op_id: string;
  code: RejectCode;
  current?: { frame_asset_id: string | null; frame_revision: string };
}

export interface ServerEvent {
  schema_version: 1;
  type: 'EVENT';
  conversation_id: string;
  event_seq: string;
  kind: 'message_created' | 'frame_selected' | 'frame_removed';
  message_seq: string;
  actor_user_id: string;
  actor_device_id: string;
  op_id: string;
  frame_asset_id: string | null;
  frame_revision: string;
  is_noop: boolean;
}

export type ServerFrame = AckFrame | RejectFrame | ServerEvent;
