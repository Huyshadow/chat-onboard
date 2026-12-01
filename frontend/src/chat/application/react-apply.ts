import type { ReactAck, ReactCount, ReactEvent, ReactMsgState, ReactOp, ReactSaved, ReactSet } from '@shared/domain/chat-domain';

export type { ReactOp };
import type { Update } from './inbound-queue';

/** What the Engine tells the Page once a page that stored `rev` of a message's reactions has committed. */
export interface ReactsSaved {
  convId: number;
  serverId: number;
  rev: number;
  ops: ReactOp[];
}

const keyOf = (convId: number, serverId: number) => `${convId}:${serverId}`;

/**
 * The reaction sets of one page (§8.8), at most one per message: a `react` update carries the message's full set at its
 * rev, and so does a message update that has reactions (its current set at `reaction_revision`: `message.reactions`). Several for one message
 * collapse to the newest rev, so the store replaces its rows once; an older one inside the page could never win anyway.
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
    if (u.kind === 'react' && u.react) offer(u.convId, u.react.serverId, u.react.rev, u.react.rows);
    else if (u.kind === 'message' && u.message?.reactionRev && u.message.reactions) offer(u.convId, u.message.serverId, u.message.reactionRev, u.message.reactions);
  }
  return [...newest.values()];
}

/**
 * For each set the store kept: the ops of every `react` update of that message in the page, in rev order. A skipped set
 * (not newer, or the message is not stored here: F8) is not reported. An op the page did not carry (the server no longer
 * holds its react_ops row) is simply missing: the Page then falls back to D1's rev rule.
 */
export function reactsSavedOf(updates: readonly Update[], saved: readonly ReactSaved[]): ReactsSaved[] {
  const ops = new Map<string, ReactOp[]>();
  for (const u of updates) {
    if (u.kind !== 'react' || !u.react?.op) continue;
    const k = keyOf(u.convId, u.react.serverId);
    ops.set(k, [...(ops.get(k) ?? []), u.react.op]);
  }
  return saved.filter((s) => !s.read).map((s) => ({
    convId: s.convId, serverId: s.serverId, rev: s.rev,
    ops: (ops.get(keyOf(s.convId, s.serverId)) ?? []).sort((a, b) => a.rev - b.rev),
  }));
}

/** The `react_read` updates of a page (v9: my READ from my other device or, via its READ_ACK, this one): the newest rev per message. */
export function reactReadsOf(updates: readonly Update[]): { convId: number; serverId: number; rev: number }[] {
  const newest = new Map<string, { convId: number; serverId: number; rev: number }>();
  for (const u of updates) {
    if (u.kind !== 'react_read' || !u.reactRead) continue;
    const k = keyOf(u.convId, u.reactRead.serverId);
    const held = newest.get(k);
    if (!held || u.reactRead.rev > held.rev) newest.set(k, { convId: u.convId, serverId: u.reactRead.serverId, rev: u.reactRead.rev });
  }
  return [...newest.values()];
}

/**
 * What the Page is told about the receiver state of my messages once a page has committed (spec 6.6, G13): one `state` event
 * per message the store tells a state for (my message). `reactKey` / `from` name the newest reaction by someone else that the
 * set added; `effect` is the tap's, when the page carried it. Another member's reaction is never `unread: false` for a set
 * that added one: the store decided it from the diff, not from the event.
 */
export function reactStatesOf(updates: readonly Update[], saved: readonly ReactSaved[]): Extract<ReactEvent, { type: 'state' }>[] {
  const out: Extract<ReactEvent, { type: 'state' }>[] = [];
  for (const s of saved) {
    if (s.unread === undefined) continue;
    const base = { type: 'state' as const, convId: s.convId, serverId: s.serverId, unread: s.unread, rev: s.rev };
    const last = s.added?.at(-1);
    if (!last || s.read) { out.push(base); continue; }
    const tap = updates
      .filter((u) => u.kind === 'react' && u.convId === s.convId && u.react?.serverId === s.serverId && u.react.op?.user === last.userId && u.react.op.reactKey === last.reactKey)
      .map((u) => u.react!.op!).sort((a, b) => a.rev - b.rev).at(-1);
    out.push({ ...base, reactKey: last.reactKey, from: last.userId, ...(tap?.effect && { effect: tap.effect }) });
  }
  return out;
}

/**
 * The store's side of a reaction state (REACT_ACK_BATCH `msgs`; Part 3 adds the pull's, with `who`): one rule everywhere, a
 * state whose `rev` is not newer than the stored one is skipped, an unknown message is skipped, and everything that is applied
 * lands in one transaction. It answers the messages it kept (the others were not newer, or not stored here).
 */
export interface ReactStateStore {
  applyReactState(conv: number, msgs: ReactMsgState[]): Promise<{ serverId: number }[]>;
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
