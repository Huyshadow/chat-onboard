import { SEEDED_REACTS, type ReactChange, type ReactRecord, type ReactSnapshot } from '../shared/domain/chat-domain';
import type { Engine } from './adapters/server/engine';
import { FrameType } from './adapters/server/frame';
import { createFrameLink } from './adapters/server/frames-link';
import type { InboundFrame, WireMessage } from './adapters/server/protocol';
import type { ReactsChange } from './application/frame-contract';
import { createFrameStore, type FrameStore } from './application/frame-store';
import { createFrameEngine, type FrameEngine } from './application/frames';
import { rowKey } from './application/react-rows';
import type { ReactionStorage } from './application/reaction-storage';

type Durable = Pick<ReactionStorage, 'applyReactChanges' | 'applyReactSnapshots'>;

/** A FrameStore that also reports when its durable writes have run (tests, shutdown). */
export interface WriteThroughStore extends FrameStore {
  settled(): Promise<void>;
}

/** The most changes one durable write carries (the DAL channel's cap); a larger batch is split, cursor on the last. */
const MAX_BATCH = 1000;

/**
 * The react engine's store is its state in memory (synchronous, as the engine needs); this writes every
 * committed change through to the durable ReactionStorage.
 *
 * KR3/KR4 rule: changes are written in batches, not one by one. Everything the engine commits before the next
 * write starts (a whole catch-up page, which it applies in one tick, or a burst of live events that arrived while
 * the previous write ran) goes out as ONE applyReactChanges call with the cursor after the last change, in one
 * transaction. The durable store keeps the same per-row revision rule as the engine, so the order of changes
 * inside a batch cannot lose a newer count.
 *
 * "Failed save → cursor stays": once a write for a conversation fails, none of its later writes run this session.
 * Its stored cursor stays before the changes it could not save, so the next session refetches from there. Other
 * conversations carry on.
 */
export function writeThrough(mem: FrameStore, durable: Durable, log: { warn(event: string, fields?: object): void }): WriteThroughStore {
  let chain: Promise<void> = Promise.resolve();
  const broken = new Set<string>();
  // Per conversation, what the next write carries: the changes and history sets in order, and the cursor after them.
  const pending = new Map<string, { changes: ReactChange[]; snapshots: ReactSnapshot[]; cursor: number }>();

  async function flush(convId: string) {
    const batch = pending.get(convId);
    pending.delete(convId);
    if (!batch || broken.has(convId)) return;
    const conv = Number(convId);
    try {
      if (batch.snapshots.length > 0) await durable.applyReactSnapshots(conv, batch.snapshots);
      const { changes } = batch;
      for (let i = 0; i < changes.length || i === 0; i += MAX_BATCH) {
        const last = i + MAX_BATCH >= changes.length;
        // Only the last part moves the cursor: a crash between parts refetches the rest.
        await durable.applyReactChanges(conv, changes.slice(i, i + MAX_BATCH), last ? batch.cursor : 0);
        if (last) break;
      }
    } catch (err) {
      broken.add(convId);
      log.warn('chat.react_save_failed', { convId: conv, cursor: batch.cursor, error: String(err) });
    }
  }

  function batchOf(convId: string) {
    let batch = pending.get(convId);
    if (!batch) {
      batch = { changes: [], snapshots: [], cursor: 0 };
      pending.set(convId, batch);
      // The write starts after everything already queued; changes committed until then join this batch.
      chain = chain.then(() => flush(convId));
    }
    return batch;
  }

  return {
    ...mem,
    applyChanges(convId, changes, nextCursor, force) {
      if (!mem.applyChanges(convId, changes, nextCursor, force)) return false;
      if (broken.has(convId)) return true;
      const batch = batchOf(convId);
      batch.changes.push(...changes);
      batch.cursor = Math.max(batch.cursor, nextCursor);
      return true;
    },
    applySnapshots(convId, snapshots) {
      if (!mem.applySnapshots(convId, snapshots)) return false;
      if (!broken.has(convId)) batchOf(convId).snapshots.push(...snapshots);
      return true;
    },
    settled: () => chain,
  };
}

function keepsReacts(x: unknown): x is Pick<ReactionStorage, 'upsertReacts' | 'reacts'> {
  return typeof x === 'object' && x !== null && 'upsertReacts' in x && 'reacts' in x;
}

function isReactionStorage(x: unknown): x is ReactionStorage {
  return typeof x === 'object' && x !== null && 'eventCursor' in x && 'applyReactChanges' in x;
}

export interface SessionFramesDeps {
  user: string;
  device: string;
  /** The chat client's send; false while there is no socket. */
  send(type: FrameType, payload: unknown): boolean;
  /** The session's persistence; counts and cursors are durable when it also implements ReactionStorage. */
  persistence: unknown;
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
  random?: () => number;
  log: { warn(event: string, fields?: object): void };
  onChange?(c: ReactsChange): void;
  /** The server's react catalogue was saved; gets the whole stored catalogue, ordered by id. */
  onReacts?(rows: ReactRecord[]): void;
}

export interface SessionFrames {
  engine: FrameEngine;
  /** Puts the react path in front of the chat engine on the socket: react frames to it, the rest to the chat engine. */
  attach(engine: Engine): Engine;
  /** A conversation the session knows of; its reacts sync from its stored event cursor. */
  addConversation(convId: number): void;
}

/**
 * Multi-react in a chat session (MR-1). The react engine goes online with the socket and offline with it, so a
 * reconnect always runs its catch-up (per conversation, from the stored cursor, beside the chat engine's message
 * SYNC; both are independent). Conversations are learned from the restored state, INBOX and DELIVER; history
 * messages carry every member's counts, which the engine stores as a history set when it is newer.
 */
export async function createSessionFrames(deps: SessionFramesDeps): Promise<SessionFrames> {
  const durable = isReactionStorage(deps.persistence) ? deps.persistence : null;
  const catalogue = keepsReacts(deps.persistence) ? deps.persistence : null;
  const link = createFrameLink(deps.send);
  const mem = createFrameStore();
  // React id -> key: the seeded six until the stored catalogue (and every REACTS_RESULT after it) fills it in.
  const keys = new Map<string, string>(SEEDED_REACTS.map((r) => [r.id, r.key]));
  const learn = (rows: ReactRecord[]) => {
    for (const r of rows) keys.set(r.reactId, r.reactKey);
  };
  // Loaded in the background: a slow or restarting DB must not hold the session's start (the seeded six cover it).
  void catalogue?.reacts().then(learn, () => undefined);
  // RC-30 reload state, used by reloadReacts below (declared before the engine that calls it).
  const reloading = new Map<number, number>();
  const owed = new Map<number, number>();
  // Messages whose stored state is read or being read (hydrate below); declared before the engine that asks for it.
  const hydrated = new Set<string>();
  const engine = createFrameEngine({
    actor: { userId: deps.user, deviceId: deps.device },
    server: link.server,
    store: durable ? writeThrough(mem, durable, deps.log) : mem,
    clock: { now: deps.now, schedule: deps.schedule },
    random: deps.random ?? Math.random,
    convIds: [],
    reactKeyOf: (id) => keys.get(id) ?? null,
    onEventsPruned: (convId) => reloadReacts(Number(convId), 0),
    // Another member changed a message whose stored played revision is not merged in yet (spec 5.6 race guard).
    needStored: hydrate,
  });
  if (deps.onChange) engine.onReactsChange(deps.onChange);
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

  // RC-30 reload: the events after a conversation's cursor were pruned, so its counts are read again from message
  // SYNC, page after page from seq 0 (every message carries its counts). The chat engine acts only on the answer to
  // its own cursor, so these pages only refresh counts. `reloading` holds the from_seq asked for; `owed` the pages a
  // closed socket could not send or lost the answer to, asked for again on the next connect.
  function reloadReacts(convId: number, fromSeq: number) {
    if (deps.send(FrameType.Sync, { conv_id: convId, from_seq: fromSeq })) {
      reloading.set(convId, fromSeq);
      owed.delete(convId);
    } else {
      owed.set(convId, fromSeq);
    }
  }
  function reloadPage(convId: number, fromSeq: number | undefined, messages: WireMessage[]) {
    if (reloading.get(convId) !== fromSeq) return;
    reloading.delete(convId);
    // A page may be cut by size before it is full, so only an empty page ends the reload.
    const last = messages.at(-1)?.server_id;
    if (last !== undefined) reloadReacts(convId, last);
  }

  function observe(m: WireMessage, convId = m.conv_id) {
    addConversation(convId);
    if (m.reaction_revision !== undefined) {
      const rows = (m.reactions ?? []).map((r) => ({ userId: r.user_id, reactKey: r.react_key, count: Number(r.count) }));
      engine.observeMessage(String(convId), m.server_id, rows, Number(m.reaction_revision));
    }
    if (m.event_seq !== undefined) {
      link.messageCreated({ convId, seq: m.server_id, eventSeq: m.event_seq, sender: m.sender, senderDevice: m.sender_device ?? '', opId: m.server_msg_id });
    }
  }

  function see(...[type, payload]: InboundFrame) {
    switch (type) {
      case FrameType.Deliver:
        observe(payload);
        return;
      case FrameType.SyncResult:
        for (const m of payload.messages ?? []) observe(m, payload.conv_id);
        reloadPage(payload.conv_id, payload.from_seq, payload.messages ?? []);
        return;
      case FrameType.Ack:
        // This device's own message: the server delivers it to the user's other devices, not back here.
        if (payload.event_seq !== undefined) {
          link.messageCreated({ convId: payload.conv_id, seq: payload.server_id, eventSeq: payload.event_seq, sender: deps.user, senderDevice: deps.device, opId: payload.client_msg_id });
        }
        return;
      case FrameType.InboxResult:
        for (const item of payload.items ?? []) addConversation(item.conv_id);
        return;
    }
  }

  // The engine starts each session empty: before a message's first tap or clear, what the device stored for it is
  // merged in, so the tap is shown and summed against every member's counts (desktop and browser alike). The tap
  // goes at once; the merge follows and keeps the newer of each row by revision. The engine also asks for it
  // (`needStored`) when another member's change lands on a message it has not merged yet: until then the message
  // shows no unplayed tap. Asked once per message; a message not stored yet is asked again on its next change.
  function hydrate(convId: string, seq: number) {
    const key = `${convId}:${seq}`;
    if (!durable || hydrated.has(key)) return;
    hydrated.add(key);
    durable.messageReacts(Number(convId), seq).then(
      (stored) => {
        if (!stored) {
          hydrated.delete(key);
          return;
        }
        const rows = new Map(stored.rows.map((r) => [rowKey(r.userId, r.reactKey), { ...r }]));
        engine.restore(convId, seq, { rows, cleared: new Map(), baseRev: stored.baseRev, reactionRev: stored.reactionRev, playedRev: stored.playedRev ?? 0, bigRev: 0 });
      },
      (err: unknown) => {
        hydrated.delete(key);
        deps.log.warn('chat.react_restore_failed', { convId: Number(convId), seq, error: String(err) });
      },
    );
  }

  return {
    engine: {
      ...engine,
      tap(convId, seq, reactId, effect) {
        hydrate(convId, seq);
        return engine.tap(convId, seq, reactId, effect);
      },
      clear(convId, seq) {
        hydrate(convId, seq);
        return engine.clear(convId, seq);
      },
      // The pill was seen and its unplayed tap played: the engine stops showing it at once, and the device keeps the
      // revision so a restart does not play it again. A failed save only means it may play once more next session.
      markPlayed(convId, seq, rev) {
        engine.markPlayed(convId, seq, rev);
        durable?.markReactionPlayed(Number(convId), seq, rev).catch((err: unknown) =>
          deps.log.warn('chat.react_played_save_failed', { convId: Number(convId), seq, rev, error: String(err) }));
      },
    },
    addConversation,
    attach(chat) {
      const { handle, onConnected, onDisconnected } = chat;
      chat.handle = (...frame) => {
        if (frame[0] === FrameType.ReactsResult) {
          const rows = (frame[1].reacts ?? []).map((r) => ({
            reactId: r.react_id, reactKey: r.react_key, renderer: r.renderer, staticPath: r.static_path, animationPath: r.animation_path ?? null, sha256: r.sha256,
          }));
          learn(rows);
          catalogue?.upsertReacts(rows)
            .then(async () => {
              const stored = await catalogue.reacts();
              learn(stored);
              deps.onReacts?.(stored);
            })
            .catch((err: unknown) => deps.log.warn('chat.reacts_save_failed', { error: String(err) }));
          return;
        }
        if (link.handle(...frame)) return;
        see(...frame);
        handle(...frame);
      };
      chat.onConnected = (hello) => {
        onConnected(hello);
        void engine.setOnline(true);
        // The react catalogue: asked for on every connect, kept for the picker and for drawing reacts.
        if (catalogue) deps.send(FrameType.Reacts, {});
        for (const [convId, fromSeq] of [...owed]) reloadReacts(convId, fromSeq);
      };
      chat.onDisconnected = () => {
        void engine.setOnline(false);
        for (const [convId, fromSeq] of reloading) owed.set(convId, fromSeq);
        reloading.clear();
        link.disconnected();
        onDisconnected();
      };
      return chat;
    },
  };
}
