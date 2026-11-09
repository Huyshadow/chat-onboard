import { afterAll, describe, expect, it } from 'vitest';
import { recordCheck, type Row } from '../../helpers/reaction/report';
import { simulate, type SimProfile } from '../../helpers/reaction/sim';

// Seeded multi-device runs of the reference client against the spec server with faults, store write failures,
// offline windows and crashes. After the run everything is let settle and the oracle must find nothing.
// Evidence for the KR1 report: `sync/sim-convergence` (profile mixed) and `o2o/sim-catchup` (profile offline).

const SEEDS = Array.from({ length: Number(process.env.STRESS_SEEDS ?? 40) }, (_, i) => i + 1);
const STEPS = 3000;

const runs: Record<SimProfile, { ran: number; passed: number }> = {
  mixed: { ran: 0, passed: 0 },
  offline: { ran: 0, passed: 0 },
};

async function run(seed: number, profile: SimProfile) {
  runs[profile].ran += 1;
  const { violations } = await simulate(seed, STEPS, { profile });
  expect(violations).toEqual([]);
  runs[profile].passed += 1;
}

function record(row: Row, name: string, profile: SimProfile) {
  const { ran, passed } = runs[profile];
  // A filtered run (-t) that skipped this profile leaves its earlier evidence alone.
  if (ran === 0) return;
  recordCheck({
    row,
    name,
    measured: `${passed}/${SEEDS.length} seeds`,
    threshold: 'all seeds converge',
    status: passed === SEEDS.length ? 'pass' : 'fail',
    tier: 'vitest',
  });
}

describe('stress: reaction sync converges under faults', () => {
  afterAll(() => {
    record('sync', 'sim-convergence', 'mixed');
    record('o2o', 'sim-catchup', 'offline');
  });

  it.each(SEEDS)('mixed seed %i: every device converges to the server, the oracle finds nothing', (seed) => run(seed, 'mixed'));

  it.each(SEEDS)('offline seed %i: the device kept offline catches up at settle, the oracle finds nothing', (seed) =>
    run(seed, 'offline'),
  );
});
