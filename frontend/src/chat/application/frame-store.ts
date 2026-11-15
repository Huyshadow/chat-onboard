import type { ServerEvent, WireOp } from './frame-contract';

/** One outbox row. `op` is the frozen wire payload: every (re)send transmits it unchanged. */
export interface OutboxOp {
  op: WireOp;
  status: 'PENDING' | 'SENDING' | 'RETRY' | 'FAILED';
  attempts: number;
  // Op id of the in-flight op this one waits for; null once its base_revision is final.
  dependsOn: string | null;
  // Set on the one resend a CONFLICT allows (new op_id, server revision). A second CONFLICT fails it.
  retried?: true;
}

export interface MessageState {
  frameId: string | null;
  revision: number;
}

export interface StoreSnapshot {
  ops: OutboxOp[];
  // convId -> event cursor
  cursors: Map<string, number>;
  // messageKey(convId, messageSeq) -> confirmed frame state
  messages: Map<string, MessageState>;
}

export interface FetchedMessage {
  messageSeq: number;
  state: MessageState;
}

export type WriteKind = 'putOp' | 'updateOp' | 'applyEvents' | 'settleOp';

/**
 * The frame engine's store: its state in memory, with the DAL's atomicity rules (the runtime writes it through to
 * the durable ReactionStorage). The harness uses it as the client's durable store.
 * Every write is all-or-nothing and returns false (changing nothing) when refused by failWrites.
 */
export interface FrameStore {
  snapshot(): StoreSnapshot;
  // Stores o and, in the same write, deletes the op `replaces` (the coalescing swap).
  putOp(o: OutboxOp, replaces?: string): boolean;
  updateOp(opId: string, patch: Partial<OutboxOp>): boolean;
  // Merges the message state (never lowering its revision) and deletes the op: an ACK, or a REJECT's current state.
  // `keep` is written in the same step in the op's place: the CONFLICT retry, or the op itself marked FAILED.
  settleOp(opId: string, convId: string, messageSeq: number, frame: MessageState, keep?: OutboxOp): boolean;
  // Merges fetched message rows and the events' message states, sets the cursor and removes the reconciled ops,
  // all in one write. `fetched` carries a message the client had to fetch first (an uncached old message).
  applyEvents(
    convId: string,
    events: ServerEvent[],
    nextCursor: number,
    reconcileOpIds: string[],
    fetched?: FetchedMessage[],
  ): boolean;
  failWrites(match: (kind: WriteKind) => boolean): void;
}

export function messageKey(convId: string, messageSeq: number): string {
  return `${convId}:${messageSeq}`;
}

/** `initial` seeds the store (copied), e.g. a cached cursor whose message rows were partly evicted. */
export function createFrameStore(initial: Partial<StoreSnapshot> = {}): FrameStore {
  const seed = structuredClone(initial);
  // Insertion order is meaningful: a message's in-flight op always precedes its dependent.
  const ops = new Map<string, OutboxOp>((seed.ops ?? []).map((o) => [o.op.op_id, o]));
  const cursors = new Map<string, number>(seed.cursors);
  const messages = new Map<string, MessageState>(seed.messages);
  let refuse: (kind: WriteKind) => boolean = () => false;

  function mergeMessage(key: string, next: MessageState) {
    const current = messages.get(key);
    if (!current || next.revision > current.revision) messages.set(key, { frameId: next.frameId, revision: next.revision });
  }

  return {
    snapshot() {
      return structuredClone({ ops: [...ops.values()], cursors, messages });
    },
    putOp(o, replaces) {
      if (refuse('putOp')) return false;
      if (replaces !== undefined && replaces !== o.op.op_id) ops.delete(replaces);
      ops.set(o.op.op_id, structuredClone(o));
      return true;
    },
    updateOp(opId, patch) {
      const current = ops.get(opId);
      if (refuse('updateOp') || !current) return false;
      ops.set(opId, { ...current, ...structuredClone(patch) });
      return true;
    },
    settleOp(opId, convId, messageSeq, frame, keep) {
      if (refuse('settleOp')) return false;
      mergeMessage(messageKey(convId, messageSeq), frame);
      // Same id: overwrite in place, so the op keeps its position in the store order.
      if (keep?.op.op_id !== opId) ops.delete(opId);
      if (keep) ops.set(keep.op.op_id, structuredClone(keep));
      return true;
    },
    applyEvents(convId, events, nextCursor, reconcileOpIds, fetched = []) {
      if (refuse('applyEvents')) return false;
      for (const m of fetched) mergeMessage(messageKey(convId, m.messageSeq), m.state);
      for (const e of events) {
        if (e.conversation_id !== convId) continue;
        mergeMessage(messageKey(convId, Number(e.message_seq)), {
          frameId: e.frame_asset_id,
          revision: Number(e.frame_revision),
        });
      }
      cursors.set(convId, nextCursor);
      for (const id of reconcileOpIds) ops.delete(id);
      return true;
    },
    failWrites(match) {
      refuse = match;
    },
  };
}
