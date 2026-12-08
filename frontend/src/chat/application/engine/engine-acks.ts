import type { StoredMessage } from '@shared/domain/chat-domain';
import type { ChatEvent } from './chat-engine';
import type { EngineCore } from './engine-core';
import { ACK_NO_PTS_MS } from './engine-helpers';
import type { Update } from './inbound-queue';

/**
 * The ACK side: what the server answers to my sends and READs (ACK batches, READ_ACK, REACT_ACK_BATCH), and the refresh
 * that asks for a catch-up when an ACK carried no pts. `apply` is the receive side's save.
 */
export function createAcks(core: EngineCore, apply: (updates: Update[], newPts: number, raised: Map<number, number>) => Promise<boolean>) {
  const { live, deps, schedule, outbox, acked, ackedAt, unstampedAcks, rejectionCodes, receipts, sendQueue, isCurrent, sendStatusChanged } = core;
  function takeBatchAck(event: Extract<ChatEvent, { type: 'ackBatch' }>) {
    if (!isCurrent() || live.stopped) return;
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
        live.ackRefreshNeeded = true;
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
      if (update.pts > live.queue.pts && update.ptsCount > 0) updates.push(update);
      else {
        unstampedAcks.set(item.clientMsgId, update);
        live.ackRefreshNeeded = true;
      }
    }
    try {
      sendQueue.answer(event.convId, { kind: 'ack', items: event.items });
    } finally {
      rejectionCodes.clear();
    }
    sendStatusChanged(event.convId);
    if (updates.length > 0) void live.queue.push(updates);
    scheduleAckRefresh();
  }

  /**
   * READ_ACK: my READ's own update, at its pts, enters the inbound queue like an ACK. pts 0 means the READ moved
   * nothing (it was not past my read id), so there is no update to wait for.
   */
  function takeReadAck(event: Extract<ChatEvent, { type: 'readAck' }>) {
    if (!isCurrent() || live.stopped) return;
    receipts.readAcked(event.convId, event.upTo);
    if (event.pts <= 0 || event.ptsCount <= 0 || event.pts <= live.queue.pts) return;
    void live.queue.push([{ pts: event.pts, ptsCount: event.ptsCount, kind: 'read', convId: event.convId, read: { upTo: event.upTo, readAt: 0 } }]);
  }

  /**
   * REACT_ACK_BATCH (v11): relayed to the Page's lane as it came. It carries each op's log seq and no counts, so it writes nothing:
   * the rows (mine included) come from the next log pull, and only that pull moves `reaction_rev` and `react_last_seq`.
   */
  function takeReactAck(ack: Extract<ChatEvent, { type: 'reactAck' }>['ack']) {
    if (isCurrent() && !live.stopped) deps.react?.({ type: 'ack', ack });
  }

  function scheduleAckRefresh() {
    if (!live.ackRefreshNeeded || !live.connected || live.ackTimer) return;
    const cancel = schedule(() => {
      if (live.ackTimer !== cancel) return;
      live.ackTimer = undefined;
      if (!live.connected || live.stopped || !isCurrent()) return;
      live.ackRefreshNeeded = false;
      const unstamped = [...unstampedAcks.values()];
      if (unstamped.length > 0) {
        // A DUP can predate the retained pts log. The ACK still supplies its committed message identity.
        void apply(unstamped, live.queue.pts, new Map()).then((saved) => {
          if (!saved && !live.stopped && isCurrent()) {
            live.ackRefreshNeeded = true;
            scheduleAckRefresh();
          }
        });
      }
      live.queue.trigger('sync_needed');
    }, ACK_NO_PTS_MS);
    live.ackTimer = cancel;
  }

  return { takeBatchAck, takeReadAck, takeReactAck, scheduleAckRefresh };
}
