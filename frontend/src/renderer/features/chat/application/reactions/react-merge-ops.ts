// The merge before a flush (sender lane, A3). Pending ops of a message are folded into the shortest list that ends in the
// same state, so a spam of taps and clears does not turn into a long batch:
//
//   +❤️ … clear ❤️        the earlier +❤️ is dropped (the clear stays: another device may have added ❤️ too)
//   … clear all           every earlier unsent op of the message is dropped
//   clear with nothing to remove (not in `mine`, no unsent + of it before)  dropped
//   clear then +          both are sent, in order
//   no server_id yet      the op waits: neither kept nor dropped
//
// `mine` is what I already have on the message: the local DB, the ACKed ops and the ops in flight. Pure: the lane applies the
// result, and a batch once chosen is never merged again (a resend is byte-for-byte the first one).

import type { PendingOp } from './pending-reacts';

export interface MergeResult {
  /** Ops to send, in tap order. */
  kept: PendingOp[];
  /** Ops that are not worth sending: removed from pending, overlay cleared. */
  dropped: PendingOp[];
}

export function mergePending(
  ops: readonly PendingOp[],
  mine: (conv: number, serverId: number) => ReadonlySet<string>,
): MergeResult {
  const byMessage = new Map<string, PendingOp[]>();
  for (const o of ops) {
    if (o.serverId === null) continue; // A2: waits for its message's server_id
    const k = `${o.conv}:${o.serverId}`;
    const list = byMessage.get(k);
    if (list) list.push(o);
    else byMessage.set(k, [o]);
  }

  const kept: PendingOp[] = [];
  const dropped: PendingOp[] = [];
  for (const list of byMessage.values()) {
    const first = list[0]!;
    // What I would have on the message once the ops kept so far were applied.
    const have = new Set(mine(first.conv, first.serverId!));
    let live: PendingOp[] = [];
    for (const o of list) {
      if (o.op === 'add') {
        live.push(o);
        have.add(o.emoji!);
      } else if (o.emoji === undefined) {
        // clear all: nothing earlier matters any more.
        if (have.size === 0) {
          dropped.push(o);
          continue;
        }
        dropped.push(...live);
        live = [o];
        have.clear();
      } else {
        if (!have.has(o.emoji)) {
          dropped.push(o);
          continue;
        }
        const emoji = o.emoji;
        const gone = live.filter((x) => x.op === 'add' && x.emoji === emoji);
        dropped.push(...gone);
        live = live.filter((x) => !gone.includes(x));
        live.push(o);
        have.delete(emoji);
      }
    }
    kept.push(...live);
  }
  return { kept: kept.sort((a, b) => a.seq - b.seq), dropped: dropped.sort((a, b) => a.seq - b.seq) };
}
