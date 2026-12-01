import type { ConvState, ReactSaved, ReceiptRow, StoredMessage } from '@shared/domain/chat-domain';
import type { ChatEvent, ChatEngine, ChatEngineDeps, ChatEngineState, ConvHeadIn, DifferencePageIn, EnginePhase, Receipt } from './chat-engine';
import { reactReadsOf, reactSetsOf, reactsSavedOf, reactStatesOf } from './react-apply';
import { createReactReadQueue } from './react-read-queue';
import { createReceipts } from './receipts';
import { createInboundQueue, type InboundQueue, type Update } from './inbound-queue';
import { isStorageFull, StorageFull, toUnsentRow, type OutboxEntry } from './persistence';
import { createSendQueue, MAX_FAILS, type SendState } from './send-queue';

import { DELIVERED_BATCH_MS } from '@shared/limits';

/** DELIVERED goes out batched (shared/limits): a burst sends one frame. */
export { DELIVERED_BATCH_MS };

/** getDifference after this long without one (spec §6.3 triggers: idle 15 min). */
export const IDLE_DIFFERENCE_MS = 15 * 60_000;

/** An ACK without pts (its log rows were pruned): getDifference after this long (spec §6.1). */
export const ACK_NO_PTS_MS = 500;

/** Final getDifference failures: `session_ended` ends the session (G3), the rest stop catch-up. */
type Stopped = 'session_ended' | 'storage_full' | 'sync_failed';

const isFinalKind = (err: unknown): err is { kind: string; retryable: boolean } =>
  err !== null && typeof err === 'object' && 'kind' in err && typeof err.kind === 'string' && 'retryable' in err && err.retryable === false;

const copyConvs = (convs: Map<number, ConvState>) => new Map([...convs].map(([id, state]) => [id, { ...state }]));
const copyOutbox = (outbox: Map<string, OutboxEntry>) =>
  new Map([...outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }]));

/**
 * The chat engine (spec §6.3). It receives only through the pts inbound queue: MSG_BATCH pushes, getDifference pages and
 * ACKs. Each page is saved in one transaction (messages, synced_id, pts, the view columns and my read id) before
 * anything is announced. It sends per conversation in outbox order; crash-recovered rows wait for the first catch-up,
 * new ones go at once (§11 D3).
 */
export function createChatEngine(deps: ChatEngineDeps, initial?: ChatEngineState): ChatEngine {
  const convs = copyConvs(initial?.convs ?? new Map());
  const outbox = copyOutbox(initial?.outbox ?? new Map());
  // Committed synced_id per conversation: DELIVERED and READ never pass it (§6.4, F9).
  const syncedIds = new Map(initial?.syncedIds ?? []);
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
  // ACKed rows with their server_id: one whose own save failed leaves the outbox once synced_id passes it (a too_far
  // snapshot jumps past it, so no later update brings it back).
  const ackedAt = new Map<string, { convId: number; serverId: number }>();
  const hashSaves = new Map<string, { sha256: string; promise: Promise<boolean> }>();
  const unstampedAcks = new Map<string, Update>();
  let ackTimer: (() => void) | undefined;
  let ackRefreshNeeded = false;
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
    synced: (convId) => syncedIds.get(convId) ?? 0,
    save: (rows) => { void deps.saveReceipts?.(rows).catch(() => undefined); },
    changed: (convId) => { if (isCurrent()) deps.changed(convId); },
    schedule,
  }, deps.user, initial?.receipts ?? []);
  // v9 (R6): the reactions of my messages I have read, batched (100 ms, ≤ 50) and sent again after a reconnect until answered.
  // `readRevs` remembers the rev of each, to tell the inbound queue what the READ_ACK's `react_read` update carries.
  const readRevs = new Map<string, number>();
  const reactReads = createReactReadQueue({
    send: (items) => {
      if (!connected || stopped || !isCurrent()) return false;
      deps.send({ type: 'reactRead', items });
      return true;
    },
    schedule,
  });
  // Chats where a stored message from someone else sits above synced_id (a hole below it): DELIVERED waits for the fill.
  const waitingDelivered = new Map<number, number>();
  let connected = false;
  let everConnected = false;
  let stopped: Stopped | null = null;
  let idleTimer: (() => void) | null = null;
  const isCurrent = () => deps.isCurrent?.() ?? true;

  function phase(p: EnginePhase) {
    if (isCurrent()) deps.phase(p);
  }

  // ---- receive: the pts inbound queue (spec §6.3, F4) ----

  /**
   * The queue is monotonic in pts; a too_far snapshot (F6) may lower it, so it starts a fresh queue from the snapshot
   * pts instead. A replaced queue is dropped: its timers and late answers reach nothing.
   */
  function newQueue(pts: number): InboundQueue {
    const q: InboundQueue = createInboundQueue({
      apply: (updates, newPts, raised) => (q === queue && q !== fenced ? apply(updates, newPts, raised) : Promise.resolve(false)),
      getDifference: (from) => { if (q === queue) fetchDifference(q, from); },
      schedule,
      ...(deps.random && { random: deps.random }),
      onCaughtUp: () => caughtUp(q),
    }, pts);
    return q;
  }

  // D3 gate: open once a getDifference loop of this engine has ended caught up.
  let gateOpen = false;
  /** A getDifference loop ended caught up (or nothing newer exists): the D3 gate opens and the phase is online. */
  function caughtUp(q: InboundQueue) {
    if (q !== queue || stopped || !isCurrent()) return;
    gateOpen = true;
    // v1/4: the Page's reaction lane resends only after a getDifference loop has ended (A5b → A5, A8).
    deps.react?.({ type: 'caughtUp' });
    // §6.4: a catch-up ended, so every chat's committed synced_id is current: DELIVERED for all chats, in one call.
    receipts.caughtUp();
    sendQueue.release();
    if (connected) phase('online');
  }
  let queue: InboundQueue = newQueue(initial?.pts ?? 0);
  // The queue a too_far snapshot is replacing: from before the snapshot transaction until it ends, it saves nothing, so
  // its (possibly higher, F6) pts can never be written over the snapshot's.
  let fenced: InboundQueue | null = null;

  function stop(reason: Stopped) {
    if (stopped) return;
    stopped = reason;
    idleTimer?.();
    idleTimer = null;
    sendQueue.offline();
    cancelAckTimer();
    if (reason === 'session_ended') deps.sessionEnded?.();
    else phase(reason);
  }

  function armIdle() {
    idleTimer?.();
    idleTimer = schedule(() => {
      idleTimer = null;
      if (connected && !stopped) queue.trigger('idle');
    }, IDLE_DIFFERENCE_MS);
  }

  /** One fetch per call; the queue follows `more` itself. */
  function fetchDifference(q: InboundQueue, pts: number) {
    if (stopped || !isCurrent()) return;
    const api = connected ? deps.difference() : null;
    // Offline: a network wait that the next connect (login/reconnect) skips.
    if (!api) { q.differenceFailed(); return; }
    armIdle();
    api.getDifference(pts).then(
      (result) => { if (q === queue) void takeDifference(q, result, pts); },
      (err: unknown) => {
        if (stopped || !isCurrent() || q !== queue) return;
        if (!isFinalKind(err)) { q.differenceFailed(); return; }
        if (err.kind === 'session_ended') stop('session_ended');
        else stop('sync_failed');
      },
    );
  }

  async function takeDifference(q: InboundQueue, result: DifferencePageIn | { retryAfterMs: number }, asked: number) {
    if (stopped || !isCurrent()) return;
    if ('retryAfterMs' in result) { q.differenceFailed(result.retryAfterMs); return; }
    if (result.tooFar) { await takeTooFar(q, result.tooFar, asked); return; }
    receipts.peers(result.receipts.map(rowOf));
    await q.difference({ updates: result.updates, pts: result.pts, more: result.more });
  }

  /**
   * too_far (spec F6, §11 D2): one transaction saves pts as given (it may go down) and the heads; the store clears only
   * the chats whose head moved past my synced_id (their sent rows, history_from back to NULL), keeps the outbox and
   * drafts, and sets my read id. Then a fresh queue continues from the snapshot pts as a new getDifference loop. A save
   * that fails leaves everything as it was and the same queue asks again with backoff. A snapshot whose pts is the one
   * that was asked (an account whose log is still empty: the server answers pts 0 with too_far) has nothing newer to
   * fetch, so the new queue is caught up at once; asking again would get the same snapshot forever. The old queue is
   * fenced for the whole snapshot transaction: a push that lands meanwhile is not saved by it (the new loop fetches it).
   */
  async function takeTooFar(q: InboundQueue, snap: { pts: number; convs: ConvHeadIn[] }, asked: number) {
    const cleared = snap.convs.filter((h) => h.lastServerId > (syncedIds.get(h.convId) ?? 0)).map((h) => h.convId);
    fenced = q;
    try {
      await deps.applyUpdates({ messages: [], syncedIds: new Map(), pts: snap.pts, snapshot: true, heads: snap.convs });
    } catch (err) {
      if (fenced === q) fenced = null;
      if (q !== queue || stopped || !isCurrent()) return;
      if (isStorageFull(err)) stop('storage_full');
      else q.differenceFailed();
      return;
    }
    if (fenced === q) fenced = null;
    if (q !== queue || stopped || !isCurrent()) return;
    const moved = new Set(cleared);
    for (const h of snap.convs) {
      const c = view(h.convId);
      if (moved.has(h.convId)) {
        c.cursor = h.lastServerId;
        c.lastSeq = h.lastServerId;
        syncedIds.set(h.convId, h.lastServerId);
        // §6.4: DELIVERED goes up to the committed synced_id, which the snapshot just set to the head.
        receipts.committed([h.convId]);
      }
      receipts.myRead(h.convId, h.readId);
      c.readSeq = Math.max(c.readSeq, h.readId);
    }
    if (settleAcked()) void deps.persistState();
    deps.difference()?.reset();
    queue = newQueue(snap.pts);
    for (const h of snap.convs) deps.changed(h.convId);
    deps.tooFar?.({ pts: snap.pts, convs: snap.convs, cleared });
    if (snap.pts === asked) caughtUp(queue);
    else queue.trigger('login');
  }

  /**
   * The queue's one-transaction save. It may be handed the same updates again after a rewind, so it must be idempotent:
   * the stores keep the first copy of a message (by conv_id, server_id) and only raise pts, synced_id and the view.
   */
  async function apply(updates: Update[], newPts: number, raised: Map<number, number>): Promise<boolean> {
    if (stopped || !isCurrent()) return false;
    const messages: StoredMessage[] = [];
    const recalls: { convId: number; serverId: number }[] = [];
    const readIds = new Map<number, number>();
    const fromOthers = new Map<number, number>();
    for (const u of updates) {
      if (u.kind === 'read') {
        // v1/3: my own READ, from this device (READ_ACK) or another one: my read id in that chat (it only goes up).
        if (u.read && u.read.upTo > 0) readIds.set(u.convId, Math.max(readIds.get(u.convId) ?? 0, u.read.upTo));
        continue;
      }
      if (u.kind === 'react_read') continue; // v9: applied below as `reactReads` (the pts is still raised by the queue)
      if (u.kind === 'recall') {
        // G5: a recall is its own row pointing at its target; the target is blanked, the recall row is not drawn.
        if (u.refSeq !== undefined) recalls.push({ convId: u.convId, serverId: u.refSeq });
        continue;
      }
      if (u.kind !== 'message' || !u.message) continue;
      // The reaction set rides in `reactSets` (once per message), not twice inside the row.
      const { reactions: _set, ...m } = u.message;
      messages.push(m);
      if (u.recalled) recalls.push({ convId: m.convId, serverId: m.serverId });
      // G6: my own message (from any of my devices) is read; the server counts it so too.
      if (m.sender === deps.user) readIds.set(m.convId, Math.max(readIds.get(m.convId) ?? 0, m.serverId));
      else fromOthers.set(m.convId, Math.max(fromOthers.get(m.convId) ?? 0, m.serverId));
    }
    // §8.8: the page's reaction sets (react updates, and message updates that carry reactions) go in its one transaction.
    const reactSets = reactSetsOf(updates);
    // v9: my READ of reactions from another device (or this one, via its READ_ACK): seen up to `rev`, no animation, in the same transaction.
    const reactReadItems = reactReadsOf(updates);
    const page = {
      messages, syncedIds: raised, pts: newPts,
      ...(readIds.size > 0 && { readIds }),
      ...(recalls.length > 0 && { recalls }),
      ...(reactSets.length > 0 && { reactSets }),
      ...(reactReadItems.length > 0 && { reactReads: reactReadItems }),
    };
    let stored: ReactSaved[];
    try {
      stored = (await deps.applyUpdates(page)) ?? [];
    } catch (err) {
      if (isStorageFull(err)) stop('storage_full');
      return false;
    }
    if (!isCurrent()) return false;
    // Saved: mirror what the transaction wrote, then announce it.
    const touched = new Set<number>([...raised.keys()]);
    let retired = false;
    for (const m of messages) {
      const c = view(m.convId);
      c.cursor = Math.max(c.cursor, m.serverId);
      c.lastSeq = Math.max(c.lastSeq, m.serverId);
      if (m.sender === deps.user && (deps.device === undefined || m.senderDeviceId === deps.device) && m.clientMsgId) {
        if (retireConfirmed(m.clientMsgId, m.convId)) retired = true;
      }
      touched.add(m.convId);
    }
    for (const [convId, readId] of readIds) {
      view(convId).readSeq = Math.max(view(convId).readSeq, readId);
      receipts.myRead(convId, readId);
      // G6: the transaction recounted unread, so the page must read the list again, whichever device did the READ.
      touched.add(convId);
    }
    if (retired) void deps.persistState();
    for (const { convId } of recalls) touched.add(convId);
    for (const [convId, syncedId] of raised) syncedIds.set(convId, Math.max(syncedIds.get(convId) ?? 0, syncedId));
    // §6.4: DELIVERED follows the commit, never the push. A row above a hole waits until synced_id reaches it.
    const owed = new Set<number>();
    for (const [convId, top] of fromOthers) { waitingDelivered.set(convId, Math.max(waitingDelivered.get(convId) ?? 0, top)); owed.add(convId); }
    for (const convId of raised.keys()) if (waitingDelivered.has(convId)) owed.add(convId);
    for (const [convId, top] of waitingDelivered) if ((syncedIds.get(convId) ?? 0) >= top) waitingDelivered.delete(convId);
    if (owed.size > 0) receipts.committed([...owed]);
    // An ACKed row whose own save failed, brought back without its client_msg_id: synced_id now covers it.
    if (settleAcked()) void deps.persistState();
    deps.received?.(updates);
    // After the commit: the Page learns which sets were stored (and the taps behind them) and re-reads the chat.
    const reacts = reactsSavedOf(updates, stored);
    for (const r of reacts) touched.add(r.convId);
    if (reacts.length > 0) deps.reactsSaved?.(reacts);
    // The receiver state of my messages (spec 6.6, G13): the badge and the C-states of the Page, after the commit.
    for (const e of reactStatesOf(updates, stored)) {
      touched.add(e.convId);
      deps.react?.(e);
    }
    for (const convId of touched) deps.changed(convId);
    return true;
  }

  function view(convId: number): ConvState {
    let c = convs.get(convId);
    if (!c) {
      c = { cursor: 0, lastSeq: 0, readSeq: 0 };
      convs.set(convId, c);
    }
    return c;
  }

  // ---- receipts ----

  const rowOf = (r: { convId: number } & Receipt): ReceiptRow => ({ convId: r.convId, userId: r.user, deliveredId: r.deliveredId, readId: r.readId, readAt: r.readAt });

  // ---- send ----

  function sendStatus(convId: number) {
    return { pending: sendQueue.pending(convId), sendState: sendStates.get(convId) ?? 'idle' as const };
  }

  function sendStatusChanged(convId: number, retryAfterMs?: number) {
    if (isCurrent()) deps.sendState?.(convId, { ...sendStatus(convId), ...(retryAfterMs !== undefined && { retryAfterMs }) });
  }

  const sendQueue = createSendQueue({
    schedule,
    transmit(convId, items) {
      if (!isCurrent() || stopped) return;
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
    ackTimer?.();
    ackTimer = undefined;
  }

  function takeBatchAck(event: Extract<ChatEvent, { type: 'ackBatch' }>) {
    if (!isCurrent() || stopped) return;
    if (event.status === 'rate_limited') {
      sendQueue.answer(event.convId, { kind: 'rate_limited', retryAfterMs: event.retryAfterMs ?? 0 });
      return;
    }
    if (event.status === 'retry') {
      sendQueue.answer(event.convId, { kind: 'retry' });
      return;
    }
    const updates: Update[] = [];
    for (const item of event.items) {
      const entry = outbox.get(item.clientMsgId);
      if (!entry || entry.convId !== event.convId) continue;
      if (item.status === 'rejected') {
        if (item.code) rejectionCodes.set(item.clientMsgId, item.code);
        continue;
      }
      // F7: my message has its server_id: the Page's taps on it leave the gate (also for a resend's `dup`).
      if (item.serverId) deps.react?.({ type: 'messageAcked', clientMsgId: item.clientMsgId, serverId: item.serverId });
      if (acked.has(item.clientMsgId)) continue;
      const ts = item.ts ?? entry.ts;
      if (item.ts !== undefined) deps.observeServerTs?.(item.ts);
      if (!item.serverId || !item.serverMsgId) {
        // The server confirmed acceptance but omitted the stored message identity. Catch-up supplies it.
        acked.add(item.clientMsgId);
        ackRefreshNeeded = true;
        continue;
      }
      acked.add(item.clientMsgId);
      ackedAt.set(item.clientMsgId, { convId: event.convId, serverId: item.serverId });
      deps.stage?.(entry, 'acked', { convId: entry.convId, seq: item.serverId });
      const att = entry.attachment;
      const attachment = att?.mediaId && att.sha256
        ? { mediaId: att.mediaId, name: att.name, size: att.size, mime: att.mime, sha256: att.sha256 }
        : undefined;
      const message: StoredMessage = {
        convId: event.convId, serverId: item.serverId, serverMsgId: item.serverMsgId, sender: deps.user,
        body: entry.body, ts, clientMsgId: item.clientMsgId,
        ...(deps.device !== undefined && { senderDeviceId: deps.device }), ...(attachment && { attachment }),
      };
      const update: Update = {
        pts: item.pts ?? 0, ptsCount: item.ptsCount ?? 0,
        kind: 'message', convId: event.convId, serverId: item.serverId, message,
      };
      if (update.pts > queue.pts && update.ptsCount > 0) updates.push(update);
      else {
        unstampedAcks.set(item.clientMsgId, update);
        ackRefreshNeeded = true;
      }
    }
    try {
      sendQueue.answer(event.convId, { kind: 'ack', items: event.items });
    } finally {
      rejectionCodes.clear();
    }
    sendStatusChanged(event.convId);
    if (updates.length > 0) void queue.push(updates);
    scheduleAckRefresh();
  }

  /**
   * READ_ACK: my READ's own update, at its pts, enters the inbound queue like an ACK. pts 0 means the READ moved
   * nothing (it was not past my read id), so there is no update to wait for.
   */
  function takeReadAck(event: Extract<ChatEvent, { type: 'readAck' }>) {
    if (!isCurrent() || stopped) return;
    receipts.readAcked(event.convId, event.upTo);
    if (event.pts <= 0 || event.ptsCount <= 0 || event.pts <= queue.pts) return;
    void queue.push([{ pts: event.pts, ptsCount: event.ptsCount, kind: 'read', convId: event.convId, read: { upTo: event.upTo, readAt: 0 } }]);
  }

  /**
   * READ_ACK `react` (v9): each item says where its `react_read` update landed in MY log. It is answered (never sent again) and its
   * update enters the inbound queue like an ACK, so the pts has no hole. pts 0: the server wrote nothing (dropped item).
   */
  function takeReactReadAck(event: Extract<ChatEvent, { type: 'reactReadAck' }>) {
    if (!isCurrent() || stopped) return;
    reactReads.answered(event.items);
    const updates: Update[] = [];
    for (const i of event.items) {
      const rev = readRevs.get(`${i.convId}:${i.serverId}`) ?? 0;
      if (i.pts <= 0 || i.ptsCount <= 0 || i.pts <= queue.pts || rev <= 0) continue;
      updates.push({ pts: i.pts, ptsCount: i.ptsCount, kind: 'react_read', convId: i.convId, serverId: i.serverId, reactRead: { serverId: i.serverId, rev } });
    }
    if (updates.length > 0) void queue.push(updates);
  }

  function scheduleAckRefresh() {
    if (!ackRefreshNeeded || !connected || ackTimer) return;
    const cancel = schedule(() => {
      if (ackTimer !== cancel) return;
      ackTimer = undefined;
      if (!connected || stopped || !isCurrent()) return;
      ackRefreshNeeded = false;
      const unstamped = [...unstampedAcks.values()];
      if (unstamped.length > 0) {
        // A DUP can predate the retained pts log. The ACK still supplies its committed message identity.
        void apply(unstamped, queue.pts, new Map()).then((saved) => {
          if (!saved && !stopped && isCurrent()) {
            ackRefreshNeeded = true;
            scheduleAckRefresh();
          }
        });
      }
      queue.trigger('sync_needed');
    }, ACK_NO_PTS_MS);
    ackTimer = cancel;
  }

  /** ACKed rows that synced_id has passed (their own save failed, then a too_far snapshot moved past them) leave the outbox. */
  function settleAcked(): boolean {
    let retired = false;
    for (const [id, at] of ackedAt) {
      if (!outbox.has(id)) ackedAt.delete(id);
      else if ((syncedIds.get(at.convId) ?? 0) >= at.serverId && retireConfirmed(id, at.convId)) retired = true;
    }
    return retired;
  }

  function persistAttachmentOutcome(entry: OutboxEntry, previous: OutboxEntry): boolean | Promise<boolean> {
    unsaved.add(entry.clientMsgId);
    const finish = (outcome: unknown) => {
      if (!isCurrent() || outbox.get(entry.clientMsgId) !== entry) return false;
      const failed = outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false);
      if (failed) {
        // The coordinator retains this outcome and retries its durability write.
        entry.state = previous.state;
        entry.attachment = previous.attachment;
      }
      unsaved.delete(entry.clientMsgId);
      deps.changed(entry.convId);
      if (!failed) syncSendRow(entry);
      return !failed;
    };
    try {
      const saved = deps.persistState();
      if (saved instanceof Promise) return saved.then(finish, () => finish(false));
      return finish(saved);
    } catch { return finish(false); }
  }

  return {
    get convs() { return copyConvs(convs); },
    get outbox() { return copyOutbox(outbox); },
    get pts() { return queue.pts; },
    snapshot() {
      return { convs: copyConvs(convs), outbox: copyOutbox(outbox), pts: queue.pts, syncedIds: new Map(syncedIds) };
    },

    onConnected(hello) {
      connected = true;
      // F3: the offset the Page mints client_msg_ids with. A server_ts of 0 is "not said", never an offset.
      if (hello && hello.serverTs > 0) {
        void deps.saveServerOffset?.(hello.serverTs - now())?.catch(() => undefined);
        deps.observeServerTs?.(hello.serverTs);
      }
      if (hello && isCurrent()) deps.hello?.(hello);
      if (stopped) return;
      phase('syncing');
      receipts.online();
      queue.trigger(everConnected ? 'reconnect' : 'login');
      everConnected = true;
      // New and already-caught-up rows go now (same ids: dedupe makes the resend safe); recovered ones wait (D3).
      sendQueue.online();
      reactReads.online();
      scheduleAckRefresh();
    },

    onDisconnected() {
      connected = false;
      sendQueue.offline();
      reactReads.offline();
      cancelAckTimer();
      receipts.offline();
      idleTimer?.();
      idleTimer = null;
    },

    front() {
      if (connected && !stopped) queue.trigger('front');
    },

    handle(event) {
      switch (event.type) {
        case 'msgBatch': {
          // A push is live: its newest message dates the server clock (getDifference pages carry old timestamps).
          let ts = 0;
          for (const u of event.updates) if (u.message) ts = Math.max(ts, u.message.ts);
          if (ts > 0) deps.observeServerTs?.(ts);
          if (!stopped) void queue.push(event.updates);
          return;
        }
        case 'syncNeeded':
          if (connected && !stopped) queue.trigger('sync_needed');
          return;
        case 'receipt':
          receipts.peers([rowOf(event)]);
          return;
        case 'readAck':
          takeReadAck(event);
          return;
        case 'reactReadAck':
          takeReactReadAck(event);
          return;
        case 'ackBatch':
          takeBatchAck(event);
          return;
        case 'reactAck':
          // Relayed as it came: the lane owns pending_reacts and the +1 overlay; nothing is saved here (§6.5).
          if (isCurrent() && !stopped) deps.react?.({ type: 'ack', convId: event.convId, items: event.items, ...(event.status && { status: event.status }), ...(event.retryAfterMs !== undefined && { retryAfterMs: event.retryAfterMs }) });
          return;
        default:
          return;
      }
    },

    async submit(e, refused, held) {
      if (!isCurrent()) return false;
      if (held && !gateOpen && !outbox.has(e.clientMsgId)) {
        recovered.add(e.clientMsgId);
        sendQueue.hold([e.clientMsgId]);
      }
      // The page may retry a send it saw time out; the id makes that a no-op instead of a duplicate.
      if (confirmed.has(e.clientMsgId)) return true;
      const existing = outbox.get(e.clientMsgId);
      if (existing && !unsaved.has(e.clientMsgId)) return true;
      if (!existing) {
        outbox.set(e.clientMsgId, { ...e, ...(e.attachment && { attachment: { ...e.attachment } }), state: e.attachment && !e.attachment.mediaId ? 'uploading' : 'pending' });
        unsaved.add(e.clientMsgId);
      }
      // This save writes the whole outbox, so it also covers rows an earlier save lost.
      const covers = [...undurable];
      const saved = deps.persistState();
      deps.changed(e.convId);
      const admitted = outbox.get(e.clientMsgId);
      if (admitted && !e.attachment) syncSendRow(admitted);
      let outcome: unknown = saved;
      if (saved instanceof Promise) {
        try { outcome = await saved; } catch { outcome = false; }
      }
      if (e.attachment && outcome !== null && typeof outcome === 'object' && 'quota' in outcome && outcome.quota === true && unsaved.has(e.clientMsgId)) {
        // No room for the file (a browser refusing it): an attachment waits for its save, so it was never sent. Take
        // it back out, or every later save would carry it and be refused too. A text message is already out and
        // takes the not-saved path below.
        outbox.delete(e.clientMsgId);
        unsaved.delete(e.clientMsgId);
        refused?.();
        deps.persistState();
        deps.changed(e.convId);
        throw new StorageFull();
      }
      const failed = outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false);
      if (!isCurrent()) return false;
      unsaved.delete(e.clientMsgId);
      const entry = outbox.get(e.clientMsgId);
      if (failed) {
        if (e.attachment) return false;
        // Cases 1 and 3: the SEND is out (or goes out on the next connect); the row lives in memory until then.
        if (entry) {
          undurable.add(e.clientMsgId);
          deps.changed(e.convId);
        }
        return true;
      }
      for (const id of covers) undurable.delete(id);
      if (undurable.delete(e.clientMsgId)) deps.changed(e.convId);
      // Sent beside its save (proposal cases 1-3): its ACK may have come first and taken it out of the outbox.
      deps.stage?.(entry ?? { ...e, state: 'pending' }, 'saved', { convId: e.convId });
      // An acked row stays in the outbox until its message is saved; the send queue has let it go, so adding it again would SEND it twice.
      if (entry && !acked.has(e.clientMsgId)) syncSendRow(entry);
      return true;
    },

    notSaved: (clientMsgId) => undurable.has(clientMsgId),
    sendStatus,

    uploaded(clientMsgId, mediaId) {
      const entry = outbox.get(clientMsgId);
      if (!isCurrent() || !entry?.attachment || entry.state !== 'uploading' || unsaved.has(clientMsgId)) return false;
      const previous = { ...entry, attachment: { ...entry.attachment } };
      entry.attachment.mediaId = mediaId;
      entry.state = 'pending';
      return persistAttachmentOutcome(entry, previous);
    },

    uploadFailed(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (!isCurrent() || !entry || entry.state !== 'uploading' || unsaved.has(clientMsgId)) return false;
      const previous = { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) };
      entry.state = 'failed';
      return persistAttachmentOutcome(entry, previous);
    },

    discard(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed' || unsaved.has(clientMsgId)) return false;
      outbox.delete(clientMsgId);
      undurable.delete(clientMsgId);
      recovered.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      return true;
    },

    retry(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed' || unsaved.has(clientMsgId)) return false;
      entry.state = entry.attachment && !entry.attachment.mediaId ? 'uploading' : 'pending';
      delete entry.attempts;
      deps.persistState();
      deps.changed(entry.convId);
      syncSendRow(entry);
      return true;
    },

    async recordAttachmentHash(clientMsgId, sha256) {
      if (!isCurrent()) return false;
      const pending = hashSaves.get(clientMsgId);
      if (pending) return pending.sha256 === sha256 ? pending.promise : false;
      const entry = outbox.get(clientMsgId);
      const attachment = entry?.attachment;
      if (!entry || !attachment) return false;
      if (attachment.sha256) return attachment.sha256 === sha256;
      const promise = (async () => {
        let outcome: unknown;
        try { outcome = await deps.persistState({ clientMsgId, sha256 }); } catch { return false; }
        if (outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false)) return false;
        if (!isCurrent() || outbox.get(clientMsgId) !== entry || entry.attachment !== attachment || entry.state !== 'uploading') return false;
        attachment.sha256 = sha256;
        deps.changed(entry.convId);
        return true;
      })();
      hashSaves.set(clientMsgId, { sha256, promise });
      try { return await promise; } finally { hashSaves.delete(clientMsgId); }
    },

    sendReacts(convId, items) {
      if (!connected || stopped || !isCurrent()) return false;
      deps.send({ type: 'react', convId, items });
      return true;
    },

    async reactRead(convId, serverId, rev) {
      if (!isCurrent() || stopped) return false;
      // Written at once on this device: a restart or a resend can never replay it, and the badge is already right.
      let saved: ReactSaved | null;
      try {
        saved = (await deps.markReactRead?.(convId, serverId, rev)) ?? null;
      } catch {
        return false;
      }
      if (!isCurrent() || stopped) return false;
      readRevs.set(`${convId}:${serverId}`, Math.max(rev, readRevs.get(`${convId}:${serverId}`) ?? 0));
      if (saved?.unread !== undefined) deps.react?.({ type: 'state', convId, serverId, unread: saved.unread, rev });
      deps.changed(convId);
      reactReads.add({ convId, serverId, rev });
      return true;
    },

    async reactReadChat(convId) {
      const rows = (await deps.unreadReacts?.(convId)) ?? [];
      let n = 0;
      for (const r of rows) if (await this.reactRead(convId, r.serverId, r.rev)) n += 1;
      return n;
    },

    /** READ never goes past the committed synced_id (§6.4): a row above a hole is not read yet. */
    markRead(convId) {
      const c = view(convId);
      c.readSeq = Math.max(c.readSeq, receipts.markRead(convId));
      return c.readSeq;
    },

    receipts(convId) {
      const members = receipts.members(convId).map(({ userId, deliveredId, readId, readAt }) => ({ userId, deliveredId, readId, readAt }));
      if (members.length > 0) return { members };
      // A chat this device holds with no receipt row from the others yet: they have delivered nothing (G12), so my
      // sent messages read "Sent".
      return convs.has(convId) ? { members: [] } : null;
    },
  };
}
