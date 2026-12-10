import type { ReactAck, ReactOpWire } from '@shared/domain/chat-view';
import type { ReactObserver } from '@shared/observe/event';
import type { PendingOp, PendingReacts } from './pending-reacts';

export type LaneState = 'A0' | 'A1' | 'A2' | 'A3' | 'A4' | 'A5' | 'A6' | 'A7' | 'A8' | 'A9' | 'A10';

export interface OverlayEntry {
  reactKey: string | null;
  op: 'add' | 'clear';
  /** +n for `add` ops in a row on the same react; 0 for `clear` (it hides all my reacts on the message). */
  delta: number;
}

export interface ReactLaneDeps {
  pending: PendingReacts;
  now(): number;
  /** [0, 1): the jitter of the backoff. */
  random(): number;
  /** Runs `fn` after `ms`; the returned function cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
  /** One batch for the chat process; false when the socket did not take it (the lane then goes the retry way). */
  transmit(conv: number, ops: ReactOpWire[]): boolean;
  /** What I already have on a message: the local DB and the ACKed ops. The lane adds the ops it sent. */
  mine(conv: number, serverId: number): ReadonlySet<string>;
  /**
   * My taps of `emoji` on a message as the local DB has them (the stored row of mine), for a clear's `amount` hint. The lane adds
   * the ACKed ops it still holds. Absent: a clear carries no amount.
   */
  mineCount?(conv: number, serverId: number, emoji: string): number;
  /** Priority pull of the open chats (the receiver owns it); the lane waits for it before it resends, at most REACT_PULL_TIMEOUT_MS. */
  pull(): Promise<void>;
  /** A message's overlay or "sending" mark changed. */
  overlayChanged(conv: number): void;
  /** This device's id: the default client_react_id is `<device>-<tap ms>-<counter>`, readable in logs. */
  device?: string;
  /** New client_react_id (tests pin it); absent: `<device>-<tap ms>-<counter>`, or crypto.randomUUID() without a device. */
  newId?(): string;
  /** Every state an op enters, for logs and tests. */
  trace?(clientReactId: string, state: LaneState): void;
  /** Action events for the test harness (react.tap, coalesced, sent, acked, latency, refused, resend, replay, ws.* and offline.*). Absent: nothing is emitted. */
  observe?: ReactObserver;
  /** performance.now() for the latency stamps; absent: `globalThis.performance.now()`. */
  mono?(): number;
  /** Runs `cb` after the next paint (the harness's `afterPaint`); absent: the latency row has no paint times. */
  afterPaint?(cb: () => void): void;
}

export interface TapInput {
  conv: number;
  serverId: number | null;
  /** My own unsent message's id, so the message ACK can map it to its server_id. */
  clientMsgId?: string;
  op: 'add' | 'clear';
  emoji?: string;
  effect?: 'big';
  /** Where the tap came from (the bar, the picker, ...), for the harness only. Absent: 'ui'. */
  source?: string;
}

export interface ReactLane {
  /** A0 -> A1 (A2): +1 at once, a new client_react_id; ops are never merged at tap time. */
  tap(input: TapInput): string;
  /** My message got its server_id: the ops waiting on it leave A2. */
  messageAcked(clientMsgId: string, serverId: number): void;
  /** REACT_ACK_BATCH: nothing is saved by it; each OK op waits for its seq in the message's counts. */
  onAck(ack: ReactAck): void;
  /** The socket dropped (A10): in-flight and pending are kept, timers stopped. `reason` is for the harness (`ws.disconnect`). */
  onDisconnect(reason?: string): void;
  /** The socket is back: pull first, then resend the in-flight batch, then flush. */
  onReconnect(): Promise<void>;
  /** Hydrate saved operations without touching the network. */
  hydrate(): void;
  /** Load pending, pull, resend, flush. */
  onAppStart(): Promise<void>;
  /** The ops of a message that are drawn as +1 / clear: unsent, in flight, ACKed and not yet read back. By server_id, or for my own unsent message by client_msg_id. */
  overlay(conv: number, serverId: number | null, clientMsgId?: string): OverlayEntry[];
  /** The page read this message's reactions at `rev` (the seq of the last log row the store applied to it): the ACKed overlay with an ACK seq up to it goes. */
  observed(conv: number, serverId: number, rev: number): void;
  /** A restored operation may already be committed, so the page shows "sending" while it awaits its ACK. */
  sendingMark(conv: number, serverId: number | null, clientMsgId?: string): boolean;
  state(clientReactId: string): LaneState;
  /** Ops that still have to be sent (`pending`) and ops sent and not ACKed (`inflight`); an ACKed op that only holds its overlay is neither. For the harness's queue panel. */
  counts(): { pending: number; inflight: number };
  /** Stops every timer. */
  dispose(): void;
}

/** performance.now() stamps of one op (observability): what is not known is left out of the `react.latency` row. */
export interface Stamps {
  tap?: number;
  enqueue?: number;
  sent?: number;
  ack?: number;
  paintOpt?: number;
}

export interface Op {
  p: PendingOp;
  state: LaneState;
  /** Loaded at start. An operation that might already be committed stays out of the optimistic count. */
  restored: boolean;
  t: Stamps;
  /** Its `react.latency` row is out (or on its way, behind the paint). */
  rowed?: boolean;
  /** Waiting for the next paint to stamp `paintOpt`. */
  painting?: boolean;
}

export interface Acked {
  op: PendingOp;
  /** The log seq the ACK named for this op: its row is in the message's counts once the message's rev reaches it. */
  seq: number;
}

export interface InFlight {
  ops: Op[];
  /** Built once: a resend is byte for byte this. */
  wire: ReactOpWire[];
  ids: string[];
  attempts: number;
  /** Observability: the same id for every send of this batch, and how many times it went out (attempt 1 is the first). */
  batchId: string;
  sends: number;
  ackTimer?: () => void;
  retryTimer?: () => void;
}

export interface Chat {
  conv: number;
  flushTimer?: () => void;
  /** Observability: the tap that armed the flush timer; a tap that lands while it runs is coalesced into it. */
  head?: string;
  inFlight?: InFlight;
  acked: Acked[];
}
