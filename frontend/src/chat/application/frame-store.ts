import type { ReactChange, ReactSnapshot } from '@shared/domain/chat-domain';
import { applyChange, applySnapshot, cloneReacts, emptyReacts, type MessageReacts } from './react-rows';

export interface StoreSnapshot {
  // convId -> event cursor
  cursors: Map<string, number>;
  // messageKey(convId, messageSeq) -> confirmed reacts
  messages: Map<string, MessageReacts>;
}

export type WriteKind = 'applyChanges' | 'applySnapshots' | 'markPlayed';

/**
 * The react engine's store: its confirmed state in memory, with the DAL's atomicity rules (the runtime writes it
 * through to the durable ReactionStorage). The harness uses it as the client's durable store. Taps not answered
 * yet are not stored: for 19 Nov they live in memory, and a reload loses them (Notion, section 4).
 * Every write is all-or-nothing and returns false (changing nothing) when refused by failWrites.
 */
export interface FrameStore {
  snapshot(): StoreSnapshot;
  /**
   * Applies the changes (each only when newer, see react-rows) and, in the same write, moves the cursor to
   * `nextCursor` unless it is 0 (an ACK that is not the next event).
   */
  applyChanges(convId: string, changes: ReactChange[], nextCursor: number, force?: boolean): boolean;
  /** History sets: each replaces a message's reacts when newer than its last one. */
  applySnapshots(convId: string, snapshots: ReactSnapshot[]): boolean;
  /** The receiver played the message's reacts through `rev` (spec 5.6): its played revision keeps the max. */
  markPlayed(convId: string, messageSeq: number, rev: number): boolean;
  failWrites(match: (kind: WriteKind) => boolean): void;
}

export function messageKey(convId: string, messageSeq: number): string {
  return `${convId}:${messageSeq}`;
}

/** `initial` seeds the store (copied), e.g. a cached cursor. */
export function createFrameStore(initial: Partial<StoreSnapshot> = {}): FrameStore {
  const cursors = new Map<string, number>(initial.cursors);
  const messages = new Map<string, MessageReacts>([...(initial.messages ?? [])].map(([k, m]) => [k, cloneReacts(m)]));
  let refuse: (kind: WriteKind) => boolean = () => false;

  const reactsOf = (key: string): MessageReacts => {
    let m = messages.get(key);
    if (!m) {
      m = emptyReacts();
      messages.set(key, m);
    }
    return m;
  };

  return {
    snapshot() {
      return { cursors: new Map(cursors), messages: new Map([...messages].map(([k, m]) => [k, cloneReacts(m)])) };
    },
    applyChanges(convId, changes, nextCursor, force = false) {
      if (refuse('applyChanges')) return false;
      for (const c of changes) applyChange(reactsOf(messageKey(convId, c.seq)), c, force);
      if (nextCursor > 0) cursors.set(convId, Math.max(cursors.get(convId) ?? 0, nextCursor));
      return true;
    },
    applySnapshots(convId, snapshots) {
      if (refuse('applySnapshots')) return false;
      for (const s of snapshots) applySnapshot(reactsOf(messageKey(convId, s.seq)), s);
      return true;
    },
    markPlayed(convId, messageSeq, rev) {
      if (refuse('markPlayed')) return false;
      const m = reactsOf(messageKey(convId, messageSeq));
      m.playedRev = Math.max(m.playedRev, rev);
      return true;
    },
    failWrites(match) {
      refuse = match;
    },
  };
}
