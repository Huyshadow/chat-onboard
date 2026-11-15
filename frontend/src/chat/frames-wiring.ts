import type { Engine } from './adapters/server/engine';
import { FrameType } from './adapters/server/frame';
import { createFrameLink } from './adapters/server/frames-link';
import type { InboundFrame, WireMessage } from './adapters/server/protocol';
import type { FrameChange } from './application/frame-contract';
import { createFrameStore, type FrameStore } from './application/frame-store';
import { createFrameEngine, type FrameEngine } from './application/frames';
import type { ReactionStorage } from './application/reaction-storage';

type Durable = Pick<ReactionStorage, 'setFrame' | 'advanceEventCursor'>;

/** A FrameStore that also reports when its durable writes have run (tests, shutdown). */
export interface WriteThroughStore extends FrameStore {
  settled(): Promise<void>;
}

/**
 * The frame engine's store is its state in memory (synchronous, as the engine needs); this writes every
 * committed change through to the durable ReactionStorage, in commit order: each frame (only kept when its
 * message is stored and the revision is newer), then the event cursor.
 *
 * The durability rule of spec step 7, "failed save → cursor stays": once a write for a conversation fails, none
 * of its later writes run this session. Its stored cursor stays before the frame it could not save, so the next
 * session refetches from there. Other conversations carry on.
 */
export function writeThrough(mem: FrameStore, durable: Durable, log: { warn(event: string, fields?: object): void }): WriteThroughStore {
  let chain: Promise<void> = Promise.resolve();
  const broken = new Set<string>();
  return {
    ...mem,
    applyEvents(convId, events, nextCursor, reconcileOpIds, fetched = []) {
      if (!mem.applyEvents(convId, events, nextCursor, reconcileOpIds, fetched)) return false;
      const rows = [
        ...fetched.map((m) => ({ seq: m.messageSeq, frameId: m.state.frameId, revision: m.state.revision })),
        ...events
          .filter((e) => e.conversation_id === convId && e.kind !== 'message_created')
          .map((e) => ({ seq: Number(e.message_seq), frameId: e.frame_asset_id, revision: Number(e.frame_revision) })),
      ];
      const conv = Number(convId);
      chain = chain.then(async () => {
        if (broken.has(convId)) return;
        try {
          for (const r of rows) await durable.setFrame(conv, r.seq, r.frameId, r.revision);
          await durable.advanceEventCursor(conv, nextCursor);
        } catch (err) {
          broken.add(convId);
          log.warn('chat.frame_save_failed', { convId: conv, cursor: nextCursor, error: String(err) });
        }
      });
      return true;
    },
    settled: () => chain,
  };
}

function keepsReacts(x: unknown): x is Pick<ReactionStorage, 'upsertReacts'> {
  return typeof x === 'object' && x !== null && 'upsertReacts' in x;
}

function isReactionStorage(x: unknown): x is ReactionStorage {
  return typeof x === 'object' && x !== null && 'eventCursor' in x && 'setFrame' in x && 'advanceEventCursor' in x;
}

export interface SessionFramesDeps {
  user: string;
  device: string;
  /** The chat client's send; false while there is no socket. */
  send(type: FrameType, payload: unknown): boolean;
  /** The session's persistence; frames and cursors are durable when it also implements ReactionStorage. */
  persistence: unknown;
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
  random?: () => number;
  log: { warn(event: string, fields?: object): void };
  onChange?(c: FrameChange): void;
}

export interface SessionFrames {
  engine: FrameEngine;
  /** Puts the frame path in front of the chat engine on the socket: frame frames to it, the rest to the chat engine. */
  attach(engine: Engine): Engine;
  /** A conversation the session knows of; its frames sync from its stored event cursor. */
  addConversation(convId: number): void;
}

/**
 * Reaction Framing in a chat session (RF-1, spec step 7). The frame engine goes online with the socket and
 * offline with it, so a reconnect always runs its catch-up (per conversation, from the stored cursor, after
 * or beside the chat engine's message SYNC; both are independent). Conversations are learned from the restored
 * state, INBOX and DELIVER; history and live messages carry their frame, which the engine merges by revision.
 */
export async function createSessionFrames(deps: SessionFramesDeps): Promise<SessionFrames> {
  const durable = isReactionStorage(deps.persistence) ? deps.persistence : null;
  const catalogue = keepsReacts(deps.persistence) ? deps.persistence : null;
  const link = createFrameLink(deps.send);
  const mem = createFrameStore();
  const engine = createFrameEngine({
    actor: { userId: deps.user, deviceId: deps.device },
    server: link.server,
    store: durable ? writeThrough(mem, durable, deps.log) : mem,
    clock: { now: deps.now, schedule: deps.schedule },
    random: deps.random ?? Math.random,
    convIds: [],
  });
  if (deps.onChange) engine.onFrameChange(deps.onChange);
  // Started but offline: nothing is sent until the socket says HELLO_OK.
  await engine.setOnline(false);
  await engine.ready();

  const known = new Set<number>();
  function addConversation(convId: number) {
    if (known.has(convId)) return;
    known.add(convId);
    if (!durable) {
      engine.addConversation(String(convId), 0);
      return;
    }
    durable.eventCursor(convId).then(
      (cursor) => engine.addConversation(String(convId), cursor),
      () => engine.addConversation(String(convId), 0),
    );
  }

  function observe(m: WireMessage, convId = m.conv_id) {
    addConversation(convId);
    if (m.frame_revision !== undefined) engine.observeMessage(String(convId), m.seq, m.frame_asset_id ?? null, m.frame_revision);
    if (m.event_seq !== undefined) {
      link.messageCreated({ convId, seq: m.seq, eventSeq: m.event_seq, sender: m.sender, senderDevice: m.sender_device ?? '', opId: m.server_msg_id });
    }
  }

  function see(...[type, payload]: InboundFrame) {
    switch (type) {
      case FrameType.Deliver:
        observe(payload);
        return;
      case FrameType.SyncResult:
        for (const m of payload.messages ?? []) observe(m, payload.conv_id);
        return;
      case FrameType.Ack:
        // This device's own message: the server delivers it to the user's other devices, not back here.
        if (payload.event_seq !== undefined) {
          link.messageCreated({ convId: payload.conv_id, seq: payload.seq, eventSeq: payload.event_seq, sender: deps.user, senderDevice: deps.device, opId: payload.client_msg_id });
        }
        return;
      case FrameType.InboxResult:
        for (const item of payload.items ?? []) addConversation(item.conv_id);
        return;
    }
  }

  return {
    engine,
    addConversation,
    attach(chat) {
      const { handle, onConnected, onDisconnected } = chat;
      chat.handle = (...frame) => {
        if (frame[0] === FrameType.ReactsResult) {
          const rows = (frame[1].reacts ?? []).map((r) => ({
            reactId: r.react_id, reactKey: r.react_key, renderer: r.renderer, staticPath: r.static_path, animationPath: r.animation_path ?? null, sha256: r.sha256,
          }));
          catalogue?.upsertReacts(rows).catch((err: unknown) => deps.log.warn('chat.reacts_save_failed', { error: String(err) }));
          return;
        }
        if (link.handle(...frame)) return;
        see(...frame);
        handle(...frame);
      };
      chat.onConnected = () => {
        onConnected();
        void engine.setOnline(true);
        // The react catalogue (RF-1): asked for on every connect, kept for the picker and for drawing frames.
        if (catalogue) deps.send(FrameType.Reacts, {});
      };
      chat.onDisconnected = () => {
        void engine.setOnline(false);
        link.disconnected();
        onDisconnected();
      };
      return chat;
    },
  };
}
