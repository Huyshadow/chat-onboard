import type { ConvHeadIn, DifferencePageIn } from './chat-engine';
import type { StoredMessage } from '@shared/domain/chat-domain';
import type { EngineCore } from './engine-core';
import { IDLE_DIFFERENCE_MS, isFinalKind, rowOf } from './engine-helpers';
import { createInboundQueue, type InboundQueue, type Update } from './inbound-queue';
import { isStorageFull } from './persistence';

/**
 * The receive side (spec §6.3, F4): the pts inbound queue, getDifference and its too_far snapshot, and the one-transaction
 * apply of a page. Creates the queue into `core.live.queue`; returns `apply`, which the ACK side reuses.
 */
export function createReceive(core: EngineCore, initialPts: number) {
  const { live, deps, schedule, aboveGap, receipts, sendQueue, isCurrent, phase, view, retireConfirmed, settleAcked, stop } = core;
  /**
   * The queue is monotonic in pts; a too_far snapshot (F6) may lower it, so it starts a fresh queue from the snapshot
   * pts instead. A replaced queue is dropped: its timers and late answers reach nothing.
   */
  function newQueue(pts: number): InboundQueue {
    const q: InboundQueue = createInboundQueue({
      apply: (updates, newPts) => (q === live.queue && q !== live.fenced ? apply(updates, newPts) : Promise.resolve(false)),
      getDifference: (from) => { if (q === live.queue) fetchDifference(q, from); },
      schedule,
      ...(deps.random && { random: deps.random }),
      onCaughtUp: () => caughtUp(q),
      onGapClosed: () => gapClosed(q),
    }, pts);
    return q;
  }

  // D3 gate: open once a getDifference loop of this engine has ended caught up.

  /** A getDifference loop ended caught up (or nothing newer exists): the D3 gate opens and the phase is online. */
  function caughtUp(q: InboundQueue) {
    if (q !== live.queue || live.stopped || !isCurrent()) return;
    live.gateOpen = true;
    // v1/4: the Page's reaction lane resends only after a getDifference loop has ended (A5b → A5, A8).
    deps.react?.({ type: 'caughtUp' });
    // §6.4: a catch-up ended with no gap open, so every chat's last_msg_id counts: held reads, then DELIVERED for all chats in one call.
    readRose(receipts.released());
    receipts.caughtUp();
    sendQueue.release();
    if (live.connected) phase('online');
  }

  /** The pts hole filled: the rows saved above it have nothing missing below them, so held receipts go out (§6.4). */
  function gapClosed(q: InboundQueue) {
    if (q !== live.queue || live.stopped || !isCurrent()) return;
    aboveGap.clear();
    readRose(receipts.released());
    if (settleAcked()) void deps.persistState();
  }

  /** Held reads that were taken: the view's read id follows my receipts row. */
  function readRose(convIds: number[]) {
    for (const convId of convIds) {
      const c = view(convId);
      c.readSeq = Math.max(c.readSeq, receipts.markRead(convId));
    }
  }

  function armIdle() {
    live.idleTimer?.();
    live.idleTimer = schedule(() => {
      live.idleTimer = null;
      if (live.connected && !live.stopped) live.queue.trigger('idle');
    }, IDLE_DIFFERENCE_MS);
  }

  /** One fetch per call; the queue follows `more` itself. */
  function fetchDifference(q: InboundQueue, pts: number) {
    if (live.stopped || !isCurrent()) return;
    const api = live.connected ? deps.difference() : null;
    // Offline: a network wait that the next connect (login/reconnect) skips.
    if (!api) { q.differenceFailed(); return; }
    armIdle();
    api.getDifference(pts).then(
      (result) => { if (q === live.queue) void takeDifference(q, result, pts); },
      (err: unknown) => {
        if (live.stopped || !isCurrent() || q !== live.queue) return;
        if (!isFinalKind(err)) { q.differenceFailed(); return; }
        if (err.kind === 'session_ended') stop('session_ended');
        else stop('sync_failed');
      },
    );
  }

  async function takeDifference(q: InboundQueue, result: DifferencePageIn | { retryAfterMs: number }, asked: number) {
    if (live.stopped || !isCurrent()) return;
    if ('retryAfterMs' in result) { q.differenceFailed(result.retryAfterMs); return; }
    if (result.tooFar) { await takeTooFar(q, result.tooFar, asked); return; }
    receipts.peers(result.receipts.map(rowOf));
    await q.difference({ updates: result.updates, pts: result.pts, more: result.more });
  }

  /**
   * too_far (spec F6, §11 D2): one transaction saves pts as given (it may go down) and the heads; the store clears only
   * the chats whose head moved past my last_msg_id, or that got a row above a pts hole (their sent rows, history_from
   * back to NULL), keeps the outbox and
   * drafts, and sets my read id. Then a fresh queue continues from the snapshot pts as a new getDifference loop. A save
   * that fails leaves everything as it was and the same queue asks again with backoff. A snapshot whose pts is the one
   * that was asked (an account whose log is still empty: the server answers pts 0 with too_far) has nothing newer to
   * fetch, so the new queue is caught up at once; asking again would get the same snapshot forever. The old queue is
   * fenced for the whole snapshot transaction: a push that lands meanwhile is not saved by it (the new loop fetches it).
   */
  async function takeTooFar(q: InboundQueue, snap: { pts: number; convs: ConvHeadIn[] }, asked: number) {
    const cleared = snap.convs.filter((h) => h.lastServerId > (core.convs.get(h.convId)?.lastSeq ?? 0) || aboveGap.has(h.convId)).map((h) => h.convId);
    live.fenced = q;
    try {
      await deps.applyUpdates({ messages: [], pts: snap.pts, snapshot: true, heads: snap.convs, cleared });
    } catch (err) {
      if (live.fenced === q) live.fenced = null;
      if (q !== live.queue || live.stopped || !isCurrent()) return;
      if (isStorageFull(err)) stop('storage_full');
      else q.differenceFailed();
      return;
    }
    if (live.fenced === q) live.fenced = null;
    if (q !== live.queue || live.stopped || !isCurrent()) return;
    const moved = new Set(cleared);
    for (const h of snap.convs) {
      const c = view(h.convId);
      if (moved.has(h.convId)) {
        c.cursor = h.lastServerId;
        c.lastSeq = h.lastServerId;
        // §6.4: DELIVERED goes up to the chat's last_msg_id, which the snapshot just set to the head.
        receipts.committed([h.convId]);
      }
      receipts.myRead(h.convId, h.readId);
      c.readSeq = Math.max(c.readSeq, h.readId);
    }
    aboveGap.clear();
    deps.difference()?.reset();
    live.queue = newQueue(snap.pts);
    if (settleAcked()) void deps.persistState();
    for (const h of snap.convs) deps.changed(h.convId);
    deps.tooFar?.({ pts: snap.pts, convs: snap.convs, cleared });
    if (snap.pts === asked) caughtUp(live.queue);
    else live.queue.trigger('login');
  }

  /**
   * The queue's one-transaction save. It may be handed the same updates again after a rewind, so it must be idempotent:
   * the stores keep the first copy of a message (by conv_id, server_id) and only raise pts and the view.
   */
  async function apply(updates: Update[], newPts: number): Promise<boolean> {
    if (live.stopped || !isCurrent()) return false;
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
      messages, pts: newPts,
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
    const touched = new Set<number>();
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
    // A row above the hole: a too_far snapshot before the fill must clear its chat (D2).
    for (const u of updates) if (u.pts > newPts && (u.kind === 'message' || u.kind === 'recall')) aboveGap.add(u.convId);
    // §6.4: DELIVERED follows the commit, never the push. While a gap is open it is held, and owed until it closes.
    if (fromOthers.size > 0) receipts.committed([...fromOthers.keys()]);
    // An ACKed row whose own save failed, brought back without its client_msg_id: last_msg_id now covers it.
    if (settleAcked()) void deps.persistState();
    deps.received?.(updates);
    for (const convId of touched) deps.changed(convId);
    return true;
  }

  live.queue = newQueue(initialPts);

  return { apply };
}
