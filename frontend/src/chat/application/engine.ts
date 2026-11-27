import { backoffDelay } from './backoff';
import type { ConvState, ReceiptRow, StoredMessage } from '@shared/domain/chat-domain';
import type { ChatEngine, ChatEngineDeps, ChatEngineState, ConvHeadIn, DifferencePageIn, EnginePhase, PeerReceipts, Receipt } from './chat-engine';
import { createInboundQueue, type InboundQueue, type Update } from './inbound-queue';
import { isStorageFull, StorageFull, type OutboxEntry } from './persistence';

/** Messages of one conversation in flight at once, unless the deps say otherwise. */
const WINDOW = 8;

/** DELIVERED goes out batched, like Zalo PC's receipt queue (`queue_delay`, 150 ms): a burst sends one per conversation. */
export const DELIVERED_BATCH_MS = 150;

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
  // Parallel send (spec step 3): a window of up to WINDOW messages per conversation is in flight at once, sent in
  // outbox order. Order is the server's: it commits a device's message only if its dev_seq is the previous one + 1
  // within its incarnation (inc), so B can never land before A. A refusal resends the window in order (go-back-N);
  // the server answers a duplicate with its first ACK.
  const inFlight = new Map<number, string[]>();
  const devSeqs = new Map<string, number>();
  const nextDevSeq = new Map<number, number>();
  // Per conversation: the server counts dev_seq per (user, device, inc, conv), so a renumbering touches only one.
  const incs = new Map<number, string>();
  let incDraws = 0;
  const resendTimers = new Map<number, () => void>();
  const window = Math.max(1, deps.sendWindow ?? WINDOW);
  // A transmitted head owns one rejection; backoff does not create another attempt.
  const awaitingSend = new Set<string>();
  // ACKed rows whose own update is on its way through the inbound queue: they stay in the outbox (so the bubble does
  // not vanish) until that save, but are never sent again.
  const acked = new Set<string>();
  // Saves still running. A text message is sent beside its save; an attachment waits for it (its upload resumes
  // from the saved file path, and takes far longer than the save anyway).
  const unsaved = new Set<string>();
  // Text messages whose outbox save failed (proposal cases 1 and 3): kept in memory and still sent, until a later
  // save that succeeds writes them (every save writes the whole outbox) or the ACK takes them out.
  const notSaved = new Set<string>();
  // ACKed sends whose own update's save failed: kept in the outbox until a later save stores the message.
  const ackedUnstored = new Map<string, { convId: number; serverId: number }>();
  const hashSaves = new Map<string, { sha256: string; promise: Promise<boolean> }>();
  const retryAttempts = new Map<string, number>();
  const retryTimers = new Set<() => void>();
  // READs made while offline are sent on the next connect.
  const owedReads = new Map<number, number>();
  // Delivered (ZL-M4): per conversation, the newest saved server_id from someone else not yet told, and what was told.
  // An entry stays until synced_id reaches it, so a row saved above a hole is told once the hole fills.
  const owedDelivered = new Map<number, number>();
  const deliveredSent = new Map<number, number>();
  let deliveredTimer: (() => void) | null = null;
  // The others' receipts: what conv_receipts held at start, then getDifference pages and RECEIPT frames.
  const peers = new Map<number, PeerReceipts>();
  for (const r of initial?.receipts ?? []) {
    if (r.userId === deps.user) continue;
    const p = peers.get(r.convId) ?? { deliveredSeq: 0, readSeq: 0 };
    peers.set(r.convId, { deliveredSeq: Math.max(p.deliveredSeq, r.deliveredId, r.readId), readSeq: Math.max(p.readSeq, r.readId) });
  }
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const now = () => deps.now?.() ?? Date.now();
  let connected = false;
  let everConnected = false;
  // D3 gate: open once a getDifference loop has ended caught up (or when nothing was recovered).
  let gateOpen = recovered.size === 0;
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

  /** A getDifference loop ended caught up (or nothing newer exists): the D3 gate opens and the phase is online. */
  function caughtUp(q: InboundQueue) {
    if (q !== queue || stopped || !isCurrent()) return;
    gateOpen = true;
    if (connected) phase('online');
    pumpAll();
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
    cancelRetries();
    inFlight.clear();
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
    takeReceipts(result.receipts);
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
        oweDelivered(h.convId, h.lastServerId);
      }
      c.readSeq = Math.max(c.readSeq, h.readId);
    }
    settleAcked([]);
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
      if (u.kind === 'recall') {
        // G5: a recall is its own row pointing at its target; the target is blanked, the recall row is not drawn.
        if (u.refSeq !== undefined) recalls.push({ convId: u.convId, serverId: u.refSeq });
        continue;
      }
      if (u.kind !== 'message' || !u.message) continue;
      const m = u.message;
      messages.push(m);
      if (u.recalled) recalls.push({ convId: m.convId, serverId: m.serverId });
      // G6: my own message (from any of my devices) is read; the server counts it so too.
      if (m.sender === deps.user) readIds.set(m.convId, Math.max(readIds.get(m.convId) ?? 0, m.serverId));
      else fromOthers.set(m.convId, Math.max(fromOthers.get(m.convId) ?? 0, m.serverId));
    }
    const page = {
      messages, syncedIds: raised, pts: newPts,
      ...(readIds.size > 0 && { readIds }),
      ...(recalls.length > 0 && { recalls }),
    };
    try {
      await deps.applyUpdates(page);
    } catch (err) {
      if (isStorageFull(err)) stop('storage_full');
      return false;
    }
    if (!isCurrent()) return false;
    // Saved: mirror what the transaction wrote, then announce it.
    const touched = new Set<number>([...raised.keys()]);
    for (const m of messages) {
      const c = view(m.convId);
      c.cursor = Math.max(c.cursor, m.serverId);
      c.lastSeq = Math.max(c.lastSeq, m.serverId);
      touched.add(m.convId);
    }
    for (const [convId, readId] of readIds) view(convId).readSeq = Math.max(view(convId).readSeq, readId);
    for (const { convId } of recalls) touched.add(convId);
    for (const [convId, syncedId] of raised) syncedIds.set(convId, Math.max(syncedIds.get(convId) ?? 0, syncedId));
    for (const [convId, top] of fromOthers) oweDelivered(convId, top);
    // synced_id rose past a row that was owed (saved earlier across a hole): tell it now.
    for (const convId of raised.keys()) if (owedDelivered.has(convId)) oweDelivered(convId, 0);
    settleAcked(messages);
    deps.received?.(updates);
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

  function flushDelivered(): void {
    deliveredTimer = null;
    if (!connected || stopped) return;
    for (const [convId, want] of owedDelivered) {
      // Up to the committed synced_id only: a row above a hole, or one whose save is in flight, is not "delivered".
      const upTo = syncedIds.get(convId) ?? 0;
      if (upTo > (deliveredSent.get(convId) ?? 0)) {
        deliveredSent.set(convId, upTo);
        deps.send({ type: 'delivered', convId, upToSeq: upTo });
      }
      if (upTo >= want) owedDelivered.delete(convId);
    }
  }

  function oweDelivered(convId: number, upTo: number): void {
    owedDelivered.set(convId, Math.max(owedDelivered.get(convId) ?? 0, upTo));
    if (connected && !deliveredTimer) deliveredTimer = schedule(flushDelivered, DELIVERED_BATCH_MS);
  }

  /** A read implies delivered; cursors only move forward, so a stale receipt never undoes a newer one. */
  function takeReceipt(convId: number, r: Receipt): boolean {
    if (r.user === deps.user) return false;
    const p = peers.get(convId) ?? { deliveredSeq: 0, readSeq: 0 };
    const next = { deliveredSeq: Math.max(p.deliveredSeq, r.deliveredSeq, r.readSeq), readSeq: Math.max(p.readSeq, r.readSeq) };
    if (next.deliveredSeq === p.deliveredSeq && next.readSeq === p.readSeq && peers.has(convId)) return false;
    peers.set(convId, next);
    return true;
  }

  function takeReceipts(receipts: ({ convId: number } & Receipt)[]) {
    const rows: ReceiptRow[] = [];
    const changed = new Set<number>();
    for (const r of receipts) {
      if (r.user === deps.user) continue;
      rows.push({ convId: r.convId, userId: r.user, deliveredId: Math.max(r.deliveredSeq, r.readSeq), readId: r.readSeq, readAt: null });
      if (takeReceipt(r.convId, r)) changed.add(r.convId);
    }
    if (rows.length > 0) void deps.saveReceipts?.(rows).catch(() => undefined);
    for (const convId of changed) deps.changed(convId);
  }

  // ---- send ----

  /** A new incarnation for a conversation: a random id, unique within this engine even when random repeats. */
  function newInc(convId: number): string {
    const draw = Math.floor((deps.random ?? Math.random)() * 2 ** 32).toString(36);
    const inc = `i${(++incDraws).toString(36)}${draw}`;
    incs.set(convId, inc);
    nextDevSeq.set(convId, 1);
    return inc;
  }

  function transmit(entry: OutboxEntry): void {
    // The transport needs only the completed attachment identity and display name.
    const attachment = entry.attachment?.mediaId ? { mediaId: entry.attachment.mediaId, name: entry.attachment.name } : undefined;
    awaitingSend.add(entry.clientMsgId);
    deps.stage?.(entry, 'transmit', { convId: entry.convId, attempt: retryAttempts.get(entry.clientMsgId) ?? 0 });
    const inc = incs.get(entry.convId) ?? newInc(entry.convId);
    deps.send({ type: 'send', convId: entry.convId, clientMsgId: entry.clientMsgId, body: entry.body, ...(attachment && { attachment }),
      devSeq: devSeqs.get(entry.clientMsgId)!, inc });
  }

  /**
   * Fills the conversation's window from the outbox, in order, without waiting for earlier ACKs, for the disk or for
   * catch-up (D3: new messages go at once). An attachment not yet saved or still uploading holds everything behind
   * it, so order holds. Crash-recovered rows wait for the first catch-up and are sent after it, with the same ids.
   */
  function pump(convId: number): void {
    if (!isCurrent() || !connected || stopped || resendTimers.has(convId)) return;
    const pending = inFlight.get(convId) ?? [];
    inFlight.set(convId, pending);
    for (const entry of outbox.values()) {
      if (entry.convId !== convId || entry.state === 'failed' || acked.has(entry.clientMsgId) || pending.includes(entry.clientMsgId)) continue;
      if (!gateOpen && recovered.has(entry.clientMsgId)) continue;
      if ((entry.attachment && unsaved.has(entry.clientMsgId)) || entry.state === 'uploading' || pending.length >= window) return;
      if (!devSeqs.has(entry.clientMsgId)) {
        if (!incs.has(convId)) newInc(convId);
        const n = nextDevSeq.get(convId) ?? 1;
        devSeqs.set(entry.clientMsgId, n);
        nextDevSeq.set(convId, n + 1);
      }
      pending.push(entry.clientMsgId);
      transmit(entry);
    }
  }

  /** Go-back-N: after one backoff, the whole window goes out again in order, with the same ids and numbers. */
  function resendWindow(convId: number, head: OutboxEntry, waitMs = 0): void {
    if (resendTimers.has(convId)) return;
    const attempt = retryAttempts.get(head.clientMsgId) ?? 0;
    retryAttempts.set(head.clientMsgId, attempt + 1);
    deps.stage?.(head, 'retry', { convId, attempt: attempt + 1 });
    const cancel = schedule(() => {
      resendTimers.delete(convId);
      if (!retryTimers.delete(cancel)) return;
      const window = inFlight.get(convId) ?? [];
      if (!connected) {
        inFlight.delete(convId);
        return;
      }
      for (const id of window) {
        const entry = outbox.get(id);
        if (entry && !acked.has(id)) transmit(entry);
      }
      pump(convId);
    }, Math.max(backoffDelay(attempt, deps.random), waitMs));
    resendTimers.set(convId, cancel);
    retryTimers.add(cancel);
  }

  function pumpAll(): void {
    for (const convId of new Set([...outbox.values()].map((e) => e.convId))) pump(convId);
  }

  function release(convId: number, clientMsgId: string): void {
    const window = inFlight.get(convId);
    const at = window?.indexOf(clientMsgId) ?? -1;
    if (window && at >= 0) window.splice(at, 1);
    devSeqs.delete(clientMsgId);
    awaitingSend.delete(clientMsgId);
    retryAttempts.delete(clientMsgId);
    pump(convId);
  }

  function cancelRetries(): void {
    for (const cancel of retryTimers) cancel();
    retryTimers.clear();
    resendTimers.clear();
    awaitingSend.clear();
  }

  /**
   * The ACK's own update (my log, pts) goes through the queue; the outbox row leaves once that save is done. A save that
   * fails keeps the row (ACKed, so it is not sent again) until a later save stores the message: the queue's retry
   * getDifference brings it back from my own log.
   */
  async function takeAck(entry: OutboxEntry, a: Extract<Parameters<ChatEngine['handle']>[0], { type: 'accepted' }>) {
    const att = entry.attachment;
    const attachment = att?.mediaId && att.sha256 ? { mediaId: att.mediaId, name: att.name, size: att.size, mime: att.mime, sha256: att.sha256 } : undefined;
    const message: StoredMessage = { convId: a.convId, serverId: a.seq, serverMsgId: a.serverMsgId, sender: deps.user, body: entry.body, ts: a.ts, ...(attachment && { attachment }), clientMsgId: entry.clientMsgId };
    let saved = true;
    if (a.pts !== undefined && a.ptsCount !== undefined) {
      saved = await queue.push([{ pts: a.pts, ptsCount: a.ptsCount, kind: 'message', convId: a.convId, serverId: a.seq, message }]);
    } else {
      // No pts (its log rows were pruned): getDifference brings the row after a short wait (spec §6.1).
      const cancel = schedule(() => {
        retryTimers.delete(cancel);
        if (connected && !stopped) queue.trigger('sync_needed');
      }, ACK_NO_PTS_MS);
      retryTimers.add(cancel);
    }
    if (!isCurrent() || outbox.get(entry.clientMsgId) !== entry) return;
    if (!saved) {
      ackedUnstored.set(entry.clientMsgId, { convId: a.convId, serverId: a.seq });
      return;
    }
    finishAck(entry.clientMsgId, a.convId);
  }

  function finishAck(clientMsgId: string, convId: number): void {
    outbox.delete(clientMsgId);
    acked.delete(clientMsgId);
    notSaved.delete(clientMsgId);
    ackedUnstored.delete(clientMsgId);
    void deps.persistState();
    deps.changed(convId);
  }

  /** ACKed rows whose own save failed leave the outbox once a save stored their message (or synced_id passed it). */
  function settleAcked(stored: StoredMessage[]): void {
    for (const [clientMsgId, at] of ackedUnstored) {
      const done = (syncedIds.get(at.convId) ?? 0) >= at.serverId || stored.some((m) => m.convId === at.convId && m.serverId === at.serverId);
      if (done && outbox.has(clientMsgId)) finishAck(clientMsgId, at.convId);
      else if (!outbox.has(clientMsgId)) ackedUnstored.delete(clientMsgId);
    }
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
      if (!failed) pump(entry.convId);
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
      inFlight.clear();
      cancelRetries();
      // F3: the offset the Page mints client_msg_ids with. A server_ts of 0 is "not said", never an offset.
      if (hello && hello.serverTs > 0) {
        void deps.saveServerOffset?.(hello.serverTs - now())?.catch(() => undefined);
        deps.observeServerTs?.(hello.serverTs);
      }
      if (stopped) return;
      phase('syncing');
      for (const [convId, upTo] of owedReads) deps.send({ type: 'read', convId, upToSeq: upTo });
      owedReads.clear();
      if (owedDelivered.size > 0 && !deliveredTimer) deliveredTimer = schedule(flushDelivered, DELIVERED_BATCH_MS);
      queue.trigger(everConnected ? 'reconnect' : 'login');
      everConnected = true;
      // New and already-caught-up rows go now (same ids: dedupe makes the resend safe); recovered ones wait (D3).
      pumpAll();
    },

    onDisconnected() {
      connected = false;
      inFlight.clear();
      cancelRetries();
      deliveredTimer?.();
      deliveredTimer = null;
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
        case 'receipt': {
          if (takeReceipt(event.convId, event)) {
            void deps.saveReceipts?.([{ convId: event.convId, userId: event.user, deliveredId: Math.max(event.deliveredSeq, event.readSeq), readId: event.readSeq, readAt: null }])
              .catch(() => undefined);
            deps.changed(event.convId);
          }
          return;
        }
        case 'accepted': {
          const a = event;
          deps.observeServerTs?.(a.ts);
          const entry = outbox.get(a.clientMsgId);
          if (!entry || acked.has(a.clientMsgId)) return;
          acked.add(a.clientMsgId);
          deps.stage?.(entry, 'acked', { convId: entry.convId, seq: a.seq });
          release(a.convId, a.clientMsgId);
          void takeAck(entry, a);
          return;
        }
        case 'sendRejected': {
          const e = event;
          const entry = outbox.get(e.clientMsgId);
          if (!entry || !connected || !inFlight.get(entry.convId)?.includes(e.clientMsgId) || !awaitingSend.delete(e.clientMsgId)) return;
          if (e.retryable) {
            // The same window, same ids and numbers, after a jittered pause: dedupe makes the resend safe, and
            // dev_seq keeps the order (a later one that arrives first is refused with out_of_order, not committed).
            resendWindow(entry.convId, entry, e.retryAfterMs);
            return;
          }
          entry.state = 'failed';
          deps.stage?.(entry, 'failed', { convId: entry.convId });
          deps.persistState();
          deps.changed(entry.convId);
          // Its number can never commit, so whatever followed it would wait on a gap for ever: renumber the rest of
          // the window under a new incarnation and send it again, in order.
          const rest = (inFlight.get(entry.convId) ?? []).filter((id) => id !== entry.clientMsgId);
          inFlight.delete(entry.convId);
          for (const id of rest) devSeqs.delete(id);
          devSeqs.delete(entry.clientMsgId);
          newInc(entry.convId);
          release(entry.convId, entry.clientMsgId);
          return;
        }
        default:
          return;
      }
    },

    async queueSend(e, refused) {
      if (!isCurrent()) return false;
      // The page may retry a send it saw time out; the id makes that a no-op instead of a duplicate.
      const existing = outbox.get(e.clientMsgId);
      if (existing && !unsaved.has(e.clientMsgId)) return true;
      if (!existing) {
        outbox.set(e.clientMsgId, { ...e, ...(e.attachment && { attachment: { ...e.attachment } }), state: e.attachment && !e.attachment.mediaId ? 'uploading' : 'pending' });
        unsaved.add(e.clientMsgId);
      }
      // This save writes the whole outbox, so it also covers rows an earlier save lost.
      const covers = [...notSaved];
      const saved = deps.persistState();
      deps.changed(e.convId);
      if (!e.attachment) pump(e.convId);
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
          notSaved.add(e.clientMsgId);
          deps.changed(e.convId);
        }
        return true;
      }
      for (const id of covers) notSaved.delete(id);
      if (notSaved.delete(e.clientMsgId)) deps.changed(e.convId);
      // Sent beside its save (proposal cases 1-3): its ACK may have come first and taken it out of the outbox.
      deps.stage?.(entry ?? { ...e, state: 'pending' }, 'saved', { convId: e.convId });
      pump(e.convId);
      return true;
    },

    notSaved: (clientMsgId) => notSaved.has(clientMsgId),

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
      notSaved.delete(clientMsgId);
      recovered.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      return true;
    },

    retry(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed' || unsaved.has(clientMsgId)) return false;
      entry.state = entry.attachment && !entry.attachment.mediaId ? 'uploading' : 'pending';
      retryAttempts.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      pump(entry.convId);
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

    /** READ never goes past the committed synced_id (§6.4): a row above a hole is not read yet. */
    markRead(convId) {
      const c = view(convId);
      const upTo = syncedIds.get(convId) ?? 0;
      if (upTo > c.readSeq) {
        c.readSeq = upTo;
        if (connected) deps.send({ type: 'read', convId, upToSeq: upTo });
        else owedReads.set(convId, upTo);
        deps.persistState();
        deps.changed(convId);
      }
      return c.readSeq;
    },

    receipts(convId) {
      const p = peers.get(convId);
      if (p) return { ...p };
      // A chat this device holds with no receipt row from the others yet: they have delivered nothing (G12), so my
      // sent messages read "Sent". Getting it from the server is v1 receipts' (getDifference/history pages, RECEIPT).
      return convs.has(convId) ? { deliveredSeq: 0, readSeq: 0 } : null;
    },
  };
}
