import type { ReactCount, ReactSaved, ReactSet } from '@shared/domain/chat-domain';
import type { Update } from './inbound-queue';

/**
 * The tap behind a `react` update (§6.5): who tapped what. The tapping device matches its +1 overlay by `clientReactId`
 * (D1); the author's pill plays another member's `add` (spec 5.6). `reactKey` is null for a `clear`.
 */
export interface ReactOp {
  user: string;
  device: string;
  clientReactId: string;
  reactKey: string | null;
  op: 'add' | 'clear';
  effect?: 'big';
  rev: number;
}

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
  return saved.map((s) => ({
    convId: s.convId, serverId: s.serverId, rev: s.rev,
    ops: (ops.get(keyOf(s.convId, s.serverId)) ?? []).sort((a, b) => a.rev - b.rev),
  }));
}
