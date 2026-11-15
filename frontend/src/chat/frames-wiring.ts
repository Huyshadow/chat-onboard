import type { ReactRecord } from '../shared/domain/chat-domain';
import type { Engine } from './adapters/server/engine';
import { FrameType } from './adapters/server/frame';
import { createFrameLink } from './adapters/server/frames-link';
import type { InboundFrame, WireMessage } from './adapters/server/protocol';
import type { FrameChange } from './application/frame-contract';
import { createFrameStore, type FrameStore } from './application/frame-store';
import { createFrameEngine, type FrameEngine } from './application/frames';
import type { ReactionStorage } from './application/reaction-storage';

type Durable = Pick<ReactionStorage, 'applyFrames'>;

/** A FrameStore that also reports when its durable writes have run (tests, shutdown). */
export interface WriteThroughStore extends FrameStore {
  settled(): Promise<void>;
}

/** The most frames one durable write carries (the DAL channel's cap); a larger batch is split, cursor on the last. */
const MAX_BATCH = 1000;

/**
 * The frame engine's store is its state in memory (synchronous, as the engine needs); this writes every
 * committed change through to the durable ReactionStorage.
 *
 * KR3/KR4 rule: changes are written in batches, not one by one. Everything the engine commits before the next
 * write starts (a whole catch-up page, which it applies in one tick, or a burst of live events that arrived while
 * the previous write ran) goes out as ONE applyFrames call: only the latest frame of each message, and the cursor
 * after the last change, in one transaction. So 50 changes on 10 messages are one write of 10 frames.
 *
 * The durability rule of spec step 7, "failed save → cursor stays": once a write for a conversation fails, none
 * of its later writes run this session. Its stored cursor stays before the frames it could not save, so the next
 * session refetches from there. Other conversations carry on.
 */
export function writeThrough(mem: FrameStore, durable: Durable, log: { warn(event: string, fields?: object): void }): WriteThroughStore {
  let chain: Promise<void> = Promise.resolve();
  const broken = new Set<string>();
  // Per conversation, what the next write carries: latest frame per message seq, and the cursor after it.
  const pending = new Map<string, { frames: Map<number, { frameId: string | null; frameRev: number }>; cursor: number }>();

  async function flush(convId: string) {
    const batch = pending.get(convId);
    pending.delete(convId);
    if (!batch || broken.has(convId)) return;
    const conv = Number(convId);
    const frames = [...batch.frames].map(([seq, f]) => ({ seq, ...f }));
    try {
      for (let i = 0; i < frames.length || i === 0; i += MAX_BATCH) {
        const last = i + MAX_BATCH >= frames.length;
        // Only the last part moves the cursor: a crash between parts refetches the rest.
        await durable.applyFrames(conv, frames.slice(i, i + MAX_BATCH), last ? batch.cursor : 0);
        if (last) break;
      }
    } catch (err) {
      broken.add(convId);
      log.warn('chat.frame_save_failed', { convId: conv, cursor: batch.cursor, error: String(err) });
    }
  }

  return {
    ...mem,
    applyEvents(convId, events, nextCursor, reconcileOpIds, fetched = []) {
      if (!mem.applyEvents(convId, events, nextCursor, reconcileOpIds, fetched)) return false;
      if (broken.has(convId)) return true;
      let batch = pending.get(convId);
      if (!batch) {
        batch = { frames: new Map(), cursor: 0 };
        pending.set(convId, batch);
        // The write starts after everything already queued; changes committed until then join this batch.
        chain = chain.then(() => flush(convId));
      }
      const keep = (seq: number, frameId: string | null, frameRev: number) => {
        const had = batch!.frames.get(seq);
        if (!had || frameRev > had.frameRev) batch!.frames.set(seq, { frameId, frameRev });
      };
      for (const m of fetched) keep(m.messageSeq, m.state.frameId, m.state.revision);
      for (const e of events) {
        if (e.conversation_id === convId && e.kind !== 'message_created') keep(Number(e.message_seq), e.frame_asset_id, Number(e.frame_revision));
      }
      batch.cursor = Math.max(batch.cursor, nextCursor);
      return true;
    },
    settled: () => chain,
  };
}

function keepsReacts(x: unknown): x is Pick<ReactionStorage, 'upsertReacts' | 'reacts'> {
  return typeof x === 'object' && x !== null && 'upsertReacts' in x && 'reacts' in x;
}

function isReactionStorage(x: unknown): x is ReactionStorage {
  return typeof x === 'object' && x !== null && 'eventCursor' in x && 'applyFrames' in x;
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
  /** The server's react catalogue was saved; gets the whole stored catalogue, ordered by id. */
  onReacts?(rows: ReactRecord[]): void;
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
          catalogue?.upsertReacts(rows)
            .then(async () => { if (deps.onReacts) deps.onReacts(await catalogue.reacts()); })
            .catch((err: unknown) => deps.log.warn('chat.reacts_save_failed', { error: String(err) }));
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
