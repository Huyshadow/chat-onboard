import type { ReactionHarnessClient, WireOp } from './contract';
import { messageKey, type ReferenceStore } from './reference-store';
import type { SpecServer } from './spec-server';

// The convergence oracle (spec 5), run after every device has settled. Each violation is one readable line
// naming the device (or user) and the message it concerns; an empty list means every invariant holds.

/** Revision drops one device showed through onFrameChange, kept from the moment the watch was created. */
export interface RevisionWatch {
  drops: string[];
}

/** Subscribe right after the client is created, so the watch sees every view change of the run. */
export function watchRevisions(client: ReactionHarnessClient): RevisionWatch {
  const highest = new Map<string, number>();
  const drops: string[] = [];
  client.onFrameChange(({ convId, messageSeq, view }) => {
    const key = messageKey(convId, messageSeq);
    const seen = highest.get(key);
    if (seen !== undefined && view.revision < seen) {
      drops.push(`${key}: revision dropped from ${seen} to ${view.revision} (${view.status} ${view.frameId ?? 'none'})`);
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
}

// "love@1" -> "love", as the server keys usage.
function frameKeyOf(assetId: string): string {
  const at = assetId.indexOf('@');
  return at < 0 ? assetId : assetId.slice(0, at);
}

const describeFrame = (frameId: string | null, revision: number) => `${frameId ?? 'none'} rev ${revision}`;

function describeOp(op: WireOp): string {
  const frame = op.type === 'FRAME_SELECT' ? ` ${op.frame_asset_id}` : '';
  return `${op.type}${frame} base ${op.base_revision}`;
}

// What one logical action is: everything but its op id.
function actionOf(op: WireOp): string {
  return JSON.stringify([
    op.type,
    op.conversation_id,
    op.message_seq,
    op.type === 'FRAME_SELECT' ? op.frame_asset_id : null,
    op.base_revision,
  ]);
}

export function checkInvariants(server: SpecServer, devices: OracleDevice[]): string[] {
  const { frames, events, ops, usage, received } = server.core.inspect();
  const out: string[] = [];

  const messagesOf = new Map<string, number[]>();
  const eventOfOp = new Map<string, (typeof events)[number]>();
  for (const e of events) {
    if (e.kind === 'message_created') {
      const seqs = messagesOf.get(e.conversation_id) ?? [];
      seqs.push(Number(e.message_seq));
      messagesOf.set(e.conversation_id, seqs);
    } else if (!eventOfOp.has(e.op_id)) {
      eventOfOp.set(e.op_id, e);
    }
  }

  for (const d of devices) {
    const { device, client, store, convIds, watch } = d;
    const snap = store.snapshot();
    const stats = client.stats();

    // (a) Every view equals the server's frame and revision, and none is left pending.
    for (const convId of convIds) {
      for (const seq of messagesOf.get(convId) ?? []) {
        const key = messageKey(convId, seq);
        const truth = frames.get(key) ?? { frameId: null, revision: 0 };
        const view = client.frameOf(convId, seq);
        if (!view) {
          out.push(`${device} ${key}: no view, server has ${describeFrame(truth.frameId, truth.revision)}`);
          continue;
        }
        if (view.frameId !== truth.frameId || view.revision !== truth.revision) {
          out.push(
            `${device} ${key}: shows ${describeFrame(view.frameId, view.revision)} (${view.status}), server has ${describeFrame(truth.frameId, truth.revision)}`,
          );
        }
        if (view.status === 'pending') out.push(`${device} ${key}: view left pending`);
      }
    }

    // (d) Each stored cursor, and the reported cursor, is at the server's high-water mark.
    const highWaters = convIds.map((convId) => server.core.highWater(convId));
    convIds.forEach((convId, i) => {
      const stored = snap.cursors.get(convId) ?? 0;
      if (stored !== highWaters[i]) out.push(`${device} ${convId}: stored cursor ${stored}, server high-water ${highWaters[i]}`);
    });
    const expectedCursor = highWaters.length === 0 ? 0 : Math.min(...highWaters);
    if (stats.eventCursor !== expectedCursor) {
      out.push(`${device}: stats().eventCursor ${stats.eventCursor}, server high-water ${expectedCursor}`);
    }

    // (e) No view ever showed a lower revision than one it had shown before.
    for (const drop of watch.drops) out.push(`${device} ${drop}`);

    // (f) Nothing is left in the outbox except FAILED ops.
    for (const o of snap.ops) {
      if (o.status === 'FAILED') continue;
      const key = messageKey(o.op.conversation_id, Number(o.op.message_seq));
      out.push(`${device} ${key}: outbox op ${o.op.op_id} left ${o.status} (${describeOp(o.op)})`);
    }

    // (g) Nothing this device did not just select itself ever played.
    if (stats.playCalls !== 0) out.push(`${device}: playCalls ${stats.playCalls}`);
  }

  // (b) Every committed op id was committed exactly once.
  for (const [opId, count] of ops) {
    if (count === 1) continue;
    const e = eventOfOp.get(opId);
    const where = e ? `${e.actor_device_id} ${messageKey(e.conversation_id, Number(e.message_seq))}` : 'unknown device';
    out.push(`${where}: op ${opId} committed ${count} times`);
  }

  // (c) Usage per user and frame key equals that user's distinct committed non-noop selects.
  const expected = new Map<string, Map<string, Set<string>>>();
  for (const e of events) {
    if (e.kind !== 'frame_selected' || e.is_noop || e.frame_asset_id === null) continue;
    const perUser = expected.get(e.actor_user_id) ?? new Map<string, Set<string>>();
    const key = frameKeyOf(e.frame_asset_id);
    const ids = perUser.get(key) ?? new Set<string>();
    ids.add(e.op_id);
    perUser.set(key, ids);
    expected.set(e.actor_user_id, perUser);
  }
  for (const user of new Set([...usage.keys(), ...expected.keys()])) {
    const counted = usage.get(user) ?? new Map<string, number>();
    const selects = expected.get(user) ?? new Map<string, Set<string>>();
    for (const key of new Set([...counted.keys(), ...selects.keys()])) {
      const have = counted.get(key) ?? 0;
      const want = selects.get(key)?.size ?? 0;
      if (have !== want) out.push(`user ${user} frame ${key}: usage ${have}, committed non-noop selects ${want}`);
    }
  }

  // (h) One action, one id: a device never sends an action the server already APPLIED for it under another op id.
  // (A repeat answered NOOP is a legitimate new tap; a retry of the same op id is the same action.)
  const applied = new Map<string, Map<string, string>>();
  const flagged = new Set<string>();
  for (const r of received) {
    const sender = `${r.actor.userId}\u0000${r.actor.deviceId}`;
    const byAction = applied.get(sender) ?? new Map<string, string>();
    applied.set(sender, byAction);
    const action = actionOf(r.op);
    const first = byAction.get(action);
    if (first !== undefined && first !== r.op.op_id && !flagged.has(r.op.op_id)) {
      flagged.add(r.op.op_id);
      const key = messageKey(r.op.conversation_id, Number(r.op.message_seq));
      out.push(`${r.actor.deviceId} ${key}: op ${r.op.op_id} repeats op ${first} already APPLIED (${describeOp(r.op)})`);
    }
    if (r.outcome === 'APPLIED' && first === undefined) byAction.set(action, r.op.op_id);
  }

  return out;
}
