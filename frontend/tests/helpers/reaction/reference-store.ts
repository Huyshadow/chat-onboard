import type { ServerEvent, WireOp } from './contract';

/** One outbox row. `op` is the frozen wire payload: every (re)send transmits it unchanged. */
export interface OutboxOp {
  op: WireOp;
  status: 'PENDING' | 'SENDING' | 'RETRY' | 'FAILED';
  attempts: number;
  // Op id of the in-flight op this one waits for; null once its base_revision is final.
  dependsOn: string | null;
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

export type WriteKind = 'putOp' | 'updateOp' | 'applyEvents' | 'settleOp';

/**
 * The reference client's durable store: an in-memory stand-in for the DAL with the same atomicity rules.
 * Every write is all-or-nothing and returns false (changing nothing) when refused by failWrites.
 */
export interface ReferenceStore {
  snapshot(): StoreSnapshot;
  // Stores o and, in the same write, deletes the op `replaces` (the coalescing swap).
  putOp(o: OutboxOp, replaces?: string): boolean;
  updateOp(opId: string, patch: Partial<OutboxOp>): boolean;
  // Merges the message state (never lowering its revision) and deletes the op: an ACK, or a CONFLICT's current state.
  settleOp(opId: string, convId: string, messageSeq: number, frame: MessageState): boolean;
  // Merges the events' message states, sets the cursor and removes the reconciled ops in one write.
  applyEvents(convId: string, events: ServerEvent[], nextCursor: number, reconcileOpIds: string[]): boolean;
  failWrites(match: (kind: WriteKind) => boolean): void;
}

export function messageKey(convId: string, messageSeq: number): string {
  return `${convId}:${messageSeq}`;
}

export function createReferenceStore(): ReferenceStore {
  // Insertion order is meaningful: a message's in-flight op always precedes its dependent.
  const ops = new Map<string, OutboxOp>();
  const cursors = new Map<string, number>();
  const messages = new Map<string, MessageState>();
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
    settleOp(opId, convId, messageSeq, frame) {
      if (refuse('settleOp')) return false;
      mergeMessage(messageKey(convId, messageSeq), frame);
      ops.delete(opId);
      return true;
    },
    applyEvents(convId, events, nextCursor, reconcileOpIds) {
      if (refuse('applyEvents')) return false;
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
