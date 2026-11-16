import type { ReactionHarnessClient, ReactRow } from './contract';
import { messageKey, type ReferenceStore } from './reference-store';
import type { SpecServer } from './spec-server';

// The convergence oracle, run after every device has settled. Each violation is one readable line naming the
// device (or user) and the message it concerns; an empty list means every invariant holds.

/** Revision drops one device showed through onReactsChange, kept from the moment the watch was created. */
export interface RevisionWatch {
  drops: string[];
}

/** Subscribe right after the client is created, so the watch sees every view change of the run. */
export function watchRevisions(client: ReactionHarnessClient): RevisionWatch {
  const highest = new Map<string, number>();
  const drops: string[] = [];
  client.onReactsChange(({ convId, messageSeq, view }) => {
    const key = messageKey(convId, messageSeq);
    const seen = highest.get(key);
    if (seen !== undefined && view.revision < seen) {
      drops.push(`${key}: revision dropped from ${seen} to ${view.revision}`);
      return;
    }
    highest.set(key, view.revision);
  });
  return { drops };
}

export interface OracleDevice {
  // The device id, used to name the device in violations.
  device: string;
  client: ReactionHarnessClient;
  store: ReferenceStore;
  convIds: string[];
  watch: RevisionWatch;
  // Taps the device made over the run (when the caller counts them): it never gets more committed.
  taps?: number;
}

const describe = (rows: ReactRow[]): string => (rows.length === 0 ? 'none' : rows.map((r) => `${r.userId} ${r.reactKey}=${r.count}`).join(', '));

export function checkInvariants(server: SpecServer, devices: OracleDevice[]): string[] {
  const { reacts, events, ops, usage, received } = server.core.inspect();
  const out: string[] = [];

  const messagesOf = new Map<string, number[]>();
  for (const e of events) {
    if (e.kind !== 'message_created') continue;
    const seqs = messagesOf.get(e.conversation_id) ?? [];
    seqs.push(Number(e.message_seq));
    messagesOf.set(e.conversation_id, seqs);
  }
  const truthOf = (convId: string, seq: number): { rows: ReactRow[]; revision: number } => {
    const state = reacts.get(messageKey(convId, seq));
    const rows: ReactRow[] = [];
    for (const [userId, perKey] of state?.counts ?? []) for (const [reactKey, count] of perKey) rows.push({ userId, reactKey, count });
    rows.sort((a, b) => (a.userId === b.userId ? (a.reactKey < b.reactKey ? -1 : 1) : a.userId < b.userId ? -1 : 1));
    return { rows, revision: state?.revision ?? 0 };
  };

  for (const d of devices) {
    const { device, client, store, convIds, watch } = d;
    const snap = store.snapshot();
    const stats = client.stats();

    // (a) Every view equals the server's counts and revision, and none is left pending.
    for (const convId of convIds) {
      for (const seq of messagesOf.get(convId) ?? []) {
        const key = messageKey(convId, seq);
        const truth = truthOf(convId, seq);
        const view = client.reactsOf(convId, seq);
        if (!view) {
          if (truth.rows.length > 0) out.push(`${device} ${key}: no view, server has ${describe(truth.rows)}`);
          continue;
        }
        if (describe(view.rows) !== describe(truth.rows) || view.revision !== truth.revision) {
          out.push(`${device} ${key}: shows ${describe(view.rows)} rev ${view.revision}, server has ${describe(truth.rows)} rev ${truth.revision}`);
        }
        if (view.pending) out.push(`${device} ${key}: view left pending`);
      }
    }

    // (d) Each stored cursor, and the reported cursor, is at the server's high-water mark.
    const highWaters = convIds.map((convId) => server.core.highWater(convId));
    convIds.forEach((convId, i) => {
      const stored = snap.cursors.get(convId) ?? 0;
      if (stored !== highWaters[i]) out.push(`${device} ${convId}: stored cursor ${stored}, server high-water ${highWaters[i]}`);
    });
    const expectedCursor = highWaters.length === 0 ? 0 : Math.min(...highWaters);
    if (stats.eventCursor !== expectedCursor) out.push(`${device}: stats().eventCursor ${stats.eventCursor}, server high-water ${expectedCursor}`);

    // (e) No view ever showed a lower revision than one it had shown before.
    for (const drop of watch.drops) out.push(`${device} ${drop}`);

    // (f) Nothing is left to send.
    if (stats.outboxSize !== 0) out.push(`${device}: ${stats.outboxSize} ops left unanswered`);

    // (g) Nothing this device did not just tap itself ever played.
    if (stats.playCalls !== 0) out.push(`${device}: playCalls ${stats.playCalls}`);

    // (h) A tap is counted at most once: the taps this device asked for, over its committed ops, never exceed the
    // taps it made. A lost ACK resent under a new op id would count its taps twice.
    if (d.taps !== undefined) {
      const seen = new Set<string>();
      let asked = 0;
      for (const r of received) {
        if (r.actor.deviceId !== device || r.op.type !== 'REACT_ADD' || seen.has(r.op.op_id)) continue;
        if (r.outcome !== 'APPLIED' && r.outcome !== 'NOOP') continue;
        seen.add(r.op.op_id);
        asked += Number(r.op.delta);
      }
      if (asked > d.taps) out.push(`${device}: ${asked} taps committed, ${d.taps} made`);
    }
  }

  // (b) Every committed op id was committed exactly once.
  for (const [opId, count] of ops) if (count !== 1) out.push(`op ${opId} committed ${count} times`);

  // (c) Usage per user and react key equals that user's accepted taps, from the events' absolute counts.
  const expected = new Map<string, Map<string, number>>();
  const last = new Map<string, number>();
  for (const e of events) {
    if (e.is_noop) continue;
    const msg = messageKey(e.conversation_id, Number(e.message_seq));
    if (e.kind === 'reactions_cleared') {
      for (const k of [...last.keys()]) if (k.startsWith(`${msg}\u0000${e.actor_user_id}\u0000`)) last.delete(k);
      continue;
    }
    if (e.kind !== 'reaction_added' || e.react_key === null) continue;
    const k = `${msg}\u0000${e.actor_user_id}\u0000${e.react_key}`;
    const accepted = Number(e.count) - (last.get(k) ?? 0);
    last.set(k, Number(e.count));
    const perUser = expected.get(e.actor_user_id) ?? new Map<string, number>();
    perUser.set(e.react_key, (perUser.get(e.react_key) ?? 0) + accepted);
    expected.set(e.actor_user_id, perUser);
  }
  for (const user of new Set([...usage.keys(), ...expected.keys()])) {
    const counted = usage.get(user) ?? new Map<string, number>();
    const taps = expected.get(user) ?? new Map<string, number>();
    for (const key of new Set([...counted.keys(), ...taps.keys()])) {
      const have = counted.get(key) ?? 0;
      const want = taps.get(key) ?? 0;
      if (have !== want) out.push(`user ${user} react ${key}: usage ${have}, accepted taps ${want}`);
    }
  }

  return out;
}
