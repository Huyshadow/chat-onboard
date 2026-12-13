import type { PendingOp } from './pending-reacts';

export interface MergeResult {
  kept: PendingOp[];
  dropped: PendingOp[];
}

/** Fold unsent ops covered by a later clear on the same message. The server decides what each remaining clear removes. */
export function mergePending(ops: readonly PendingOp[]): MergeResult {
  // Walking backward lets later clears cover earlier ops. A null entry means clear all.
  const cleared = new Map<string, Set<string> | null>();
  const kept: PendingOp[] = [];
  const dropped: PendingOp[] = [];
  for (const op of ops.toSorted((a, b) => b.seq - a.seq)) {
    if (op.serverId === null) continue;
    const key = `${op.conv}:${op.serverId}`;
    const emojis = cleared.get(key);
    if (emojis === null || (op.emoji !== undefined && emojis?.has(op.emoji))) {
      dropped.push(op);
      continue;
    }
    kept.push(op);
    if (op.op === 'clear') {
      if (op.emoji === undefined) cleared.set(key, null);
      else if (emojis) emojis.add(op.emoji);
      else cleared.set(key, new Set([op.emoji]));
    }
  }
  return { kept: kept.reverse(), dropped: dropped.reverse() };
}
