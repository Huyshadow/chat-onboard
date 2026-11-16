import { rng } from '../chat-model-server';
import { createFakeScheduler } from '../fake-scheduler';
import { KR1 } from './contract';
import { checkInvariants, watchRevisions, type OracleDevice } from './oracle';
import { createReferenceClient, type ReferenceFlags } from './reference-client';
import { createReferenceStore, type WriteKind } from './reference-store';
import { reactKeyOfId, type Actor } from './spec-core';
import { createSpecServer, type Faults } from './spec-server';

// A seeded multi-device run: three devices (two users) on one conversation tap reacts, clear theirs, go offline,
// reload, crash and lose store writes while the server drops ACKs, duplicates, reorders and disconnects. Then everything settles
// and the oracle checks convergence. A helper, not a test file: sync.stress.ts and mutants.stress.ts share it.

export type SimProfile = 'mixed' | 'offline';

export interface SimResult {
  violations: string[];
  // Server arrival times (virtual ms) of d1's react ops, in order.
  wireTimes: number[];
}

const CONV = 'c1';
const MESSAGES = 5;
const CATALOG = ['love@1', 'fire@1', 'clap@1', 'wow@1'];
const DEVICES: Actor[] = [
  { userId: 'u1', deviceId: 'd1' },
  { userId: 'u1', deviceId: 'd2' },
  { userId: 'u2', deviceId: 'd3' },
];
// Profile `offline`: this device is offline from step 0 until settle, still tapping and reloading.
const OFFLINE_DEVICE = 'd3';
const RUN_FAULTS: Faults = { dropAckRate: 0.1, duplicateEventRate: 0.1, reorderEventRate: 0.1, disconnectRate: 0.02 };
const NO_FAULTS: Faults = { dropAckRate: 0, duplicateEventRate: 0, reorderEventRate: 0, disconnectRate: 0 };
const WRITE_KINDS: WriteKind[] = ['applyChanges', 'applySnapshots'];
const MAX_ADVANCE_MS = 200;
const MAX_FAIL_WINDOW_STEPS = 10;
const SETTLE_ROUNDS = 5;

// Cumulative action thresholds over one draw; the rest of [0, 1) advances the clock.
const P_TAP = 0.25;
const P_CLEAR = P_TAP + 0.05;
const P_TOGGLE = P_CLEAR + 0.04;
const P_RESTART = P_TOGGLE + 0.03;
const P_FAIL_WRITES = P_RESTART + 0.02;

interface Device extends OracleDevice {
  client: ReturnType<typeof createReferenceClient>;
  online: boolean;
  // Step at which this device's write-failure window closes; -1 when none is open.
  failUntil: number;
}

export interface SimOptions {
  profile?: SimProfile;
  // Mutants (mutants.stress.ts), applied to every client.
  flags?: Partial<ReferenceFlags>;
}

export async function simulate(seed: number, steps: number, opts: SimOptions = {}): Promise<SimResult> {
  const profile = opts.profile ?? 'mixed';
  const random = rng(seed);
  const derive = () => rng(Math.floor(random() * 2 ** 32));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const clock = createFakeScheduler();
  const server = createSpecServer({
    random: derive(),
    schedule: clock.schedule,
    now: clock.now,
    oneWayMs: KR1.latencyOneWayMs,
    jitterMs: KR1.latencyJitterMs,
    catalog: CATALOG,
  });
  for (const userId of new Set(DEVICES.map((a) => a.userId))) server.core.addMember(CONV, userId);
  server.core.seedMessages(CONV, MESSAGES);

  const devices: Device[] = DEVICES.map((actor) => {
    const store = createReferenceStore();
    const client = createReferenceClient({
      actor, server, store, clock, random: derive(), convIds: [CONV], flags: opts.flags,
      reactKeyOf: (id) => (CATALOG.includes(id) ? reactKeyOfId(id) : null),
    });
    return { device: actor.deviceId, client, store, convIds: [CONV], watch: watchRevisions(client), online: true, failUntil: -1, taps: 0 };
  });
  const violations: string[] = [];

  async function quiesceAll(): Promise<boolean> {
    let settled = true;
    for (const d of devices) {
      try {
        await d.client.quiesce();
      } catch (e) {
        settled = false;
        violations.push(`${d.device}: quiesce failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return settled;
  }

  // Everyone starts synced to the seeded messages, then the faults switch on.
  for (const d of devices) await d.client.ready();
  await quiesceAll();
  Object.assign(server.faults, RUN_FAULTS);
  if (profile === 'offline') {
    const d = devices.find((x) => x.device === OFFLINE_DEVICE) as Device;
    d.online = false;
    await d.client.setOnline(false);
  }
  const togglable = devices.filter((d) => profile !== 'offline' || d.device !== OFFLINE_DEVICE);

  for (let step = 0; step < steps; step += 1) {
    for (const d of devices) {
      if (d.failUntil < 0 || step < d.failUntil) continue;
      d.store.failWrites(() => false);
      d.failUntil = -1;
    }
    const r = random();
    if (r < P_TAP) {
      const d = pick(devices);
      d.taps = (d.taps ?? 0) + 1;
      d.client.tap(CONV, 1 + Math.floor(random() * MESSAGES), pick(CATALOG));
    } else if (r < P_CLEAR) {
      pick(devices).client.clear(CONV, 1 + Math.floor(random() * MESSAGES));
    } else if (r < P_TOGGLE) {
      const d = pick(togglable);
      d.online = !d.online;
      await d.client.setOnline(d.online);
    } else if (r < P_RESTART) {
      const d = pick(devices);
      if (random() < 0.5) await d.client.reload();
      else d.client.crashAndRestart();
    } else if (r < P_FAIL_WRITES) {
      const d = pick(devices);
      const kinds = new Set(random() < 0.5 ? WRITE_KINDS : [pick(WRITE_KINDS)]);
      d.store.failWrites((kind) => kinds.has(kind));
      d.failUntil = step + 1 + Math.floor(random() * MAX_FAIL_WINDOW_STEPS);
    } else {
      clock.advance(Math.floor(random() * (MAX_ADVANCE_MS + 1)));
    }
  }

  // Settle: no faults, no write failures, everyone online, then quiesce until a full round changes nothing.
  Object.assign(server.faults, NO_FAULTS);
  for (const d of devices) {
    d.store.failWrites(() => false);
    d.failUntil = -1;
    d.online = true;
    await d.client.setOnline(true);
  }
  const { events, received } = server.core.inspect();
  const mark = () => `${events.length}/${received.length}`;
  for (let round = 1; ; round += 1) {
    const before = mark();
    if (!(await quiesceAll())) break;
    if (mark() === before) break;
    if (round === SETTLE_ROUNDS) {
      violations.push(`settle: still changing after ${SETTLE_ROUNDS} quiesce rounds`);
      break;
    }
  }

  violations.push(...checkInvariants(server, devices));
  const wireTimes = received.filter((x) => x.actor.deviceId === 'd1').map((x) => x.at);
  return { violations, wireTimes };
}
