import type { AppliedReact, LatestOnMine, PulledMsg, ReactAck, ReactCount, ReactSet } from '@shared/domain/chat-domain';
import type { Update } from './inbound-queue';

const keyOf = (convId: number, serverId: number) => `${convId}:${serverId}`;

/**
 * The reaction sets of one page, at most one per message: a message update that has reactions carries its current set at
 * `reaction_revision` (`message.reactions`). Several for one message collapse to the newest rev, so the store replaces its rows
 * once; an older one inside the page could never win anyway. Reactions are not in the pts log since v10: only message rows carry them.
 */
export function reactSetsOf(updates: readonly Update[]): ReactSet[] {
  const newest = new Map<string, ReactSet>();
  const offer = (convId: number, serverId: number, rev: number, rows: readonly ReactCount[]) => {
    if (rev <= 0) return;
    const k = keyOf(convId, serverId);
    const held = newest.get(k);
    if (!held || rev > held.rev) newest.set(k, { convId, serverId, rev, rows: rows.map((r) => ({ ...r })) });
  };
  for (const u of updates) {
    if (u.kind === 'message' && u.message?.reactionRev && u.message.reactions) offer(u.convId, u.message.serverId, u.message.reactionRev, u.message.reactions);
  }
  return [...newest.values()];
}

/**
 * The store's side of a reaction state (a REACT_ACK_BATCH's `msgs`, and a pull's, with `who`): one rule everywhere, a state whose
 * `rev` is not newer than the stored one is skipped, an unknown message is skipped, and everything that is applied lands in one
 * transaction. It answers the messages it kept (the others were not newer, or not stored here), with the emojis that went up.
 */
export interface ReactStateStore {
  applyReactState(conv: number, msgs: PulledMsg[], opts?: { syncedAt?: number; snapshot?: boolean; latestOnMine?: LatestOnMine; checked?: number[] }): Promise<AppliedReact[]>;
}

/**
 * An OK ACK on the store: for each of its messages, whether the ACK was newer than what this device already held (false: a newer
 * pull or push got there first, which the sender lane reads as "late ACK, skip"). A write that throws is thrown on: the caller
 * does not answer the lane then, so the lane resends the batch and the server replays the same state.
 */
export async function applyReactAck(
  store: Pick<ReactStateStore, 'applyReactState'>,
  ack: Extract<ReactAck, { status: 'OK' }>,
): Promise<{ msg: number; applied: boolean }[]> {
  if (ack.msgs.length === 0) return [];
  const kept = new Set((await store.applyReactState(ack.conv, ack.msgs)).map((r) => r.serverId));
  return ack.msgs.map((m) => ({ msg: m.msg, applied: kept.has(m.msg) }));
}
