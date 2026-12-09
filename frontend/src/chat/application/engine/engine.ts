import type { ChatEngine, ChatEngineDeps, ChatEngineState } from './chat-engine';
import { createAcks } from './engine-acks';
import { createEngineCore } from './engine-core';
import { copyConvs, copyOutbox, rowOf } from './engine-helpers';
import { createOutboxOps } from './engine-outbox';
import { createReceive } from './engine-receive';

/**
 * The chat engine (spec §6.3). It receives only through the pts inbound queue: MSG_BATCH pushes, getDifference pages and
 * ACKs. Each page is saved in one transaction (messages, synced_id, pts, the view columns and my read id) before
 * anything is announced. It sends per conversation in outbox order; crash-recovered rows wait for the first catch-up,
 * new ones go at once (§11 D3).
 */
export function createChatEngine(deps: ChatEngineDeps, initial?: ChatEngineState): ChatEngine {
  const core = createEngineCore(deps, initial);
  const { live, convs, outbox, syncedIds, now, receipts, sendQueue, isCurrent, phase, view, sendStatus, cancelAckTimer } = core;
  const { apply } = createReceive(core, initial?.pts ?? 0);
  const { takeBatchAck, takeReadAck, takeReactAck, scheduleAckRefresh } = createAcks(core, apply);

  return {
    get convs() { return copyConvs(convs); },
    get outbox() { return copyOutbox(outbox); },
    get pts() { return live.queue.pts; },
    snapshot() {
      return { convs: copyConvs(convs), outbox: copyOutbox(outbox), pts: live.queue.pts, syncedIds: new Map(syncedIds) };
    },

    onConnected(hello) {
      live.connected = true;
      // F3: the offset the Page mints client_msg_ids with. A server_ts of 0 is "not said", never an offset.
      if (hello && hello.serverTs > 0) {
        void deps.saveServerOffset?.(hello.serverTs - now())?.catch(() => undefined);
        deps.observeServerTs?.(hello.serverTs);
      }
      if (hello && isCurrent()) deps.hello?.(hello);
      if (live.stopped) return;
      phase('syncing');
      receipts.online();
      live.queue.trigger(live.everConnected ? 'reconnect' : 'login');
      live.everConnected = true;
      // New and already-caught-up rows go now (same ids: dedupe makes the resend safe); recovered ones wait (D3).
      sendQueue.online();
      scheduleAckRefresh();
    },

    onDisconnected() {
      live.connected = false;
      sendQueue.offline();
      cancelAckTimer();
      receipts.offline();
      live.idleTimer?.();
      live.idleTimer = null;
    },

    front() {
      if (live.connected && !live.stopped) live.queue.trigger('front');
    },

    handle(event) {
      switch (event.type) {
        case 'msgBatch': {
          // A push is live: its newest message dates the server clock (getDifference pages carry old timestamps).
          let ts = 0;
          for (const u of event.updates) if (u.message) ts = Math.max(ts, u.message.ts);
          if (ts > 0) deps.observeServerTs?.(ts);
          if (!live.stopped) void live.queue.push(event.updates);
          return;
        }
        case 'syncNeeded':
          if (live.connected && !live.stopped) live.queue.trigger('sync_needed');
          return;
        case 'receipt':
          receipts.peers([rowOf(event)]);
          return;
        case 'readAck':
          takeReadAck(event);
          return;
        case 'ackBatch':
          takeBatchAck(event);
          return;
        case 'reactAck':
          takeReactAck(event.ack);
          return;
        case 'reactSignal':
          // v11: other devices' reaction changes (no counts); the receiver pulls the chat's log.
          if (isCurrent() && !live.stopped) deps.reactSignal?.(event.signal);
          return;
        default:
          return;
      }
    },

    ...createOutboxOps(core),
    sendStatus,

    sendReacts(convId, ops) {
      if (!live.connected || live.stopped || !isCurrent()) return false;
      deps.send({ type: 'react', convId, ops });
      return true;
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
