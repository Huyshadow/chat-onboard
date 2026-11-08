import { describe, expect, it } from 'vitest';
import { rng } from '../../helpers/chat-model-server';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
import { KR1, type FrameSelectOp } from '../../helpers/reaction/contract';
import { checkInvariants, watchRevisions } from '../../helpers/reaction/oracle';
import { createReferenceClient, NO_FLAGS, type ReferenceFlags } from '../../helpers/reaction/reference-client';
import { createReferenceStore } from '../../helpers/reaction/reference-store';
import { simulate, type SimProfile } from '../../helpers/reaction/sim';
import type { Actor } from '../../helpers/reaction/spec-core';
import { createSpecServer } from '../../helpers/reaction/spec-server';
import { maxInRollingWindow } from '../../helpers/reaction/stats';

// Mutant clients: the reference client with one deliberate bug switched on. Each must be caught by the oracle
// over the seeded sims or by a targeted scenario, and the unmutated client must not be: proof that the KR1
// harness detects the bugs it is meant to find.

const SEEDS = Array.from({ length: 10 }, (_, i) => i + 1);
const STEPS = 3000;
const PROFILES: SimProfile[] = ['mixed', 'offline'];
const MUTANTS = Object.keys(NO_FLAGS) as (keyof ReferenceFlags)[];

const CATALOG = ['love@1', 'fire@1', 'clap@1'];
const me: Actor = { userId: 'u1', deviceId: 'd1' };
const peer: Actor = { userId: 'u2', deviceId: 'd2' };

// One synced device on one conversation, faults off. The peer is a member whose ops the test applies directly.
async function oneDevice(flags: Partial<ReferenceFlags>) {
  const clock = createFakeScheduler();
  const server = createSpecServer({
    random: rng(1),
    schedule: clock.schedule,
    now: clock.now,
    oneWayMs: KR1.latencyOneWayMs,
    jitterMs: KR1.latencyJitterMs,
    catalog: CATALOG,
  });
  server.core.addMember('c1', me.userId);
  server.core.addMember('c1', peer.userId);
  server.core.seedMessages('c1', 3);
  const store = createReferenceStore();
  const client = createReferenceClient({ actor: me, server, store, clock, random: rng(2), convIds: ['c1'], flags });
  const watch = watchRevisions(client);
  await client.ready();
  await client.quiesce();
  return { clock, server, store, client, watch };
}

// The outbox row must be committed before the op is sent: with the write refused, nothing may reach the server.
async function sendsUnsavedOp(flags: Partial<ReferenceFlags>): Promise<boolean> {
  const { server, store, client } = await oneDevice(flags);
  store.failWrites((kind) => kind === 'putOp');
  client.select('c1', 1, 'love@1');
  await client.quiesce();
  return server.core.inspect().received.some((r) => r.actor.deviceId === me.deviceId);
}

// KR1 spam: 20 taps in 1 s on one message reach the server as <= 2 frame ops in any rolling second.
async function spamsTheServer(flags: Partial<ReferenceFlags>): Promise<boolean> {
  const { clock, server, client } = await oneDevice(flags);
  for (let i = 0; i < KR1.spamTapsPerSec; i += 1) {
    client.select('c1', 1, CATALOG[i % CATALOG.length] as string);
    clock.advance(1000 / KR1.spamTapsPerSec);
  }
  await client.quiesce();
  // First arrival per op id: a retransmit is not a new request.
  const firstAt = new Map<string, number>();
  for (const r of server.core.inspect().received) {
    if (r.actor.deviceId === me.deviceId && !firstAt.has(r.op.op_id)) firstAt.set(r.op.op_id, r.at);
  }
  return maxInRollingWindow([...firstAt.values()], 1000) > KR1.spamMaxReqPerSec;
}

// The cursor moves only over applied events: a peer event committed just before this device's own op, and not
// yet delivered to it, must still be applied. The ACK's event_seq is past it; the oracle judges the end state.
async function skipsUnseenEvent(flags: Partial<ReferenceFlags>): Promise<boolean> {
  const { clock, server, store, client, watch } = await oneDevice(flags);
  // Applied on the server core directly: committed, but no live event is pushed to this device.
  const unseen: FrameSelectOp = {
    schema_version: 1,
    type: 'FRAME_SELECT',
    op_id: `${peer.deviceId}:unseen`,
    conversation_id: 'c1',
    message_seq: '2',
    frame_asset_id: 'fire@1',
    base_revision: '0',
  };
  server.core.apply(peer, unseen, clock.now());
  client.select('c1', 1, 'love@1');
  await client.quiesce();
  return checkInvariants(server, [{ device: me.deviceId, client, store, convIds: ['c1'], watch }]).length > 0;
}

/** True when any targeted check fails or any seed of the sim (either profile) reports a violation. */
async function detectViolations(flags: Partial<ReferenceFlags>, seeds: number[]): Promise<boolean> {
  if (await sendsUnsavedOp(flags)) return true;
  if (await spamsTheServer(flags)) return true;
  if (await skipsUnseenEvent(flags)) return true;
  for (const seed of seeds) {
    for (const profile of PROFILES) {
      const { violations } = await simulate(seed, STEPS, { profile, flags });
      if (violations.length > 0) return true;
    }
  }
  return false;
}

function detectMutant(name: keyof ReferenceFlags, seeds: number[]): Promise<boolean> {
  return detectViolations({ [name]: true }, seeds);
}

describe('stress: mutant clients are caught by the harness', () => {
  it('baseline (no flags) is not flagged', async () => {
    expect(await detectViolations({}, SEEDS)).toBe(false);
  });

  it.each(MUTANTS)('%s is caught', async (name) => {
    expect(await detectMutant(name, SEEDS)).toBe(true);
  });
});
