import type { ConvState } from '@shared/domain/chat-domain';
import type { ChatEngineDeps, ChatEngineState, EnginePhase } from './chat-engine';
import type { InboundQueue, Update } from './inbound-queue';
import { createReceipts } from './receipts';
import { copyConvs, copyOutbox, type Stopped } from './engine-helpers';
import { toUnsentRow, type OutboxEntry } from './persistence';
import { createSendQueue, MAX_FAILS, type SendState } from './send-queue';

/**
 * The engine's shared state and the small operations every part needs: the per-chat view columns, the outbox and its
 * bookkeeping sets, the receipts module, the send queue and `stop`. `createReceive`, `createAcks` and `createOutboxOps`
 * work on it; `createChatEngine` composes them.
 */
export function createEngineCore(deps: ChatEngineDeps, initial?: ChatEngineState) {
  /**
   * What changes while an engine runs, shared by its modules. `queue` is the pts inbound queue (set by `createReceive`);
   * `fenced` is the queue a too_far snapshot is replacing: from before the snapshot transaction until it ends, it saves
   * nothing, so its (possibly higher, F6) pts can never be written over the snapshot's.
   */
  const live = {
    ackTimer: undefined as (() => void) | undefined,
    ackRefreshNeeded: false,
    connected: false,
    everConnected: false,
    stopped: null as Stopped | null,
    idleTimer: null as (() => void) | null,
    // D3 gate: open once a getDifference loop of this engine has ended caught up.
    gateOpen: false,
    // Set by createReceive before the engine is returned.
    queue: undefined as unknown as InboundQueue,
    fenced: null as InboundQueue | null,
  };
  const convs = copyConvs(initial?.convs ?? new Map());
  const outbox = copyOutbox(initial?.outbox ?? new Map());
  // Chats that got a row above a pts hole since the gap opened: a too_far snapshot clears them (D2). Emptied when it closes.
  const aboveGap = new Set<number>();
  // Crash-recovered unsent rows (D3): they wait until a getDifference loop ends caught up.
  const recovered = new Set([...outbox.values()].filter((e) => e.state !== 'failed').map((e) => e.clientMsgId));
  // ACKed rows whose own update is on its way through the inbound queue: they stay in the outbox (so the bubble does
  // not vanish) until that save, but are never sent again.
  const acked = new Set<string>();
  // Ids this engine saw confirmed and retired, newest last: a late retry of the Page's hand-over is a no-op, not a
  // second SEND of the same id. Bounded; an older id the server answers `dup`.
  const confirmed = new Set<string>();
  const CONFIRMED_KEEP = 512;
  // Saves still running. A text message is sent beside its save; an attachment waits for it (its upload resumes
  // from the saved file path, and takes far longer than the save anyway).
  const unsaved = new Set<string>();
  // Text messages whose outbox save failed (proposal cases 1 and 3): kept in memory and still sent, until a later
  // save that succeeds writes them (every save writes the whole outbox) or the ACK takes them out.
  const undurable = new Set<string>();
  // ACKed rows with their server_id: one whose own save failed leaves the outbox once the chat's last_msg_id passes it
  // with no gap open (a too_far snapshot jumps past it, so no later update brings it back).
  const ackedAt = new Map<string, { convId: number; serverId: number }>();
  const hashSaves = new Map<string, { sha256: string; promise: Promise<boolean> }>();
  const unstampedAcks = new Map<string, Update>();
  const sendStates = new Map<number, SendState>();
  const rejectionCodes = new Map<string, string>();
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const now = () => deps.now?.() ?? Date.now();
  // Receipts (§6.4): DELIVERED, READ and the others' receipts. The module owns the rules; the engine feeds it commits.
  const receipts = createReceipts({
    send: (f) => { if (f.type === 'delivered') deps.send({ type: 'delivered', items: f.items }); else deps.send({ type: 'read', convId: f.convId, upTo: f.upTo }); },
    limit: (convId) => held() ? null : convs.get(convId)?.lastSeq ?? 0,
    save: (rows) => { void deps.saveReceipts?.(rows).catch(() => undefined); },
    changed: (convId) => { if (isCurrent()) deps.changed(convId); },
    schedule,
  }, deps.user, initial?.receipts ?? []);
  const isCurrent = () => deps.isCurrent?.() ?? true;
  // §6.4, F9: DELIVERED and READ wait while a pts gap is open.
  const held = () => live.queue.gapOpen;

  function phase(p: EnginePhase) {
    if (isCurrent()) deps.phase(p);
  }

  function stop(reason: Stopped) {
    if (live.stopped) return;
    live.stopped = reason;
    live.idleTimer?.();
    live.idleTimer = null;
    sendQueue.offline();
    cancelAckTimer();
    if (reason === 'session_ended') deps.sessionEnded?.();
    else phase(reason);
  }

  function view(convId: number): ConvState {
    let c = convs.get(convId);
    if (!c) {
      c = { cursor: 0, lastSeq: 0, readSeq: 0 };
      convs.set(convId, c);
    }
    return c;
  }

  function sendStatus(convId: number) {
    return { pending: sendQueue.pending(convId), sendState: sendStates.get(convId) ?? 'idle' as const };
  }

  function sendStatusChanged(convId: number, retryAfterMs?: number) {
    if (isCurrent()) deps.sendState?.(convId, { ...sendStatus(convId), ...(retryAfterMs !== undefined && { retryAfterMs }) });
  }

  const sendQueue = createSendQueue({
    schedule,
    transmit(convId, items) {
      if (!isCurrent() || live.stopped) return;
      for (const row of items) {
        const entry = outbox.get(row.clientMsgId);
        if (entry) deps.stage?.(entry, 'transmit', { convId, attempt: row.attempts });
      }
      deps.send({ type: 'sendBatch', convId, items });
    },
    state(convId, next, retryAfterMs) {
      if (next === 'idle') sendStates.delete(convId);
      else sendStates.set(convId, next);
      sendStatusChanged(convId, retryAfterMs);
    },
    attempts(id, attempt) {
      const entry = outbox.get(id);
      if (!entry) return;
      entry.attempts = attempt;
      deps.stage?.(entry, 'retry', { convId: entry.convId, attempt });
      if (attempt < MAX_FAILS) void deps.persistState();
    },
    failed(ids) {
      const touched = new Set<number>();
      for (const id of ids) {
        const entry = outbox.get(id);
        if (!entry) continue;
        entry.state = 'failed';
        const code = rejectionCodes.get(id);
        deps.stage?.(entry, 'failed', { convId: entry.convId, ...(code && { code }) });
        touched.add(entry.convId);
      }
      if (touched.size === 0) return;
      void deps.persistState();
      for (const convId of touched) deps.changed(convId);
    },
  });
  sendQueue.hold([...recovered]);
  for (const entry of outbox.values()) sendQueue.add(toUnsentRow(entry));

  function syncSendRow(entry: OutboxEntry) {
    if (entry.state === 'failed') sendQueue.forget(entry.clientMsgId);
    else sendQueue.add(toUnsentRow(entry));
    sendStatusChanged(entry.convId);
  }

  function retireConfirmed(id: string, convId: number) {
    if (outbox.get(id)?.convId !== convId) return false;
    outbox.delete(id);
    acked.delete(id);
    ackedAt.delete(id);
    confirmed.add(id);
    if (confirmed.size > CONFIRMED_KEEP) confirmed.delete(confirmed.values().next().value!);
    unstampedAcks.delete(id);
    undurable.delete(id);
    recovered.delete(id);
    sendQueue.forget(id);
    sendStatusChanged(convId);
    return true;
  }

  function cancelAckTimer() {
    live.ackTimer?.();
    live.ackTimer = undefined;
  }

  /** ACKed rows that the chat's last_msg_id has passed with no gap open (their own save failed, then a too_far snapshot moved past them) leave the outbox. */
  function settleAcked(): boolean {
    let retired = false;
    if (live.queue.gapOpen) return retired;
    for (const [id, at] of ackedAt) {
      if (!outbox.has(id)) ackedAt.delete(id);
      else if ((convs.get(at.convId)?.lastSeq ?? 0) >= at.serverId && retireConfirmed(id, at.convId)) retired = true;
    }
    return retired;
  }

  return {
    deps, schedule, now, convs, outbox, aboveGap, recovered, acked, confirmed, unsaved, undurable, ackedAt, hashSaves,
    unstampedAcks, sendStates, rejectionCodes, receipts, sendQueue, isCurrent, phase, view, sendStatus,
    sendStatusChanged, syncSendRow, retireConfirmed, settleAcked, cancelAckTimer, stop, live,
  };
}

export type EngineCore = ReturnType<typeof createEngineCore>;
