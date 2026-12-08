import { describe, expect, it } from 'vitest';
import { createClientIdClock } from '../../src/renderer/features/chat/application/send/client-id';

describe('client id clock', () => {
  it('mints the current millisecond as a decimal string', () => {
    const clock = createClientIdClock({ now: () => 1_000 });
    expect(clock.next()).toBe('1000');
  });

  it('never repeats an id within the same millisecond', () => {
    const clock = createClientIdClock({ now: () => 1_000 });
    expect([clock.next(), clock.next(), clock.next()]).toEqual(['1000', '1001', '1002']);
  });

  it('keeps increasing when the local clock steps backwards', () => {
    let t = 5_000;
    const clock = createClientIdClock({ now: () => t });
    clock.next();
    t = 4_000;
    expect(clock.next()).toBe('5001');
  });

  it('starts above a persisted high-water mark, so a restart after a clock rollback cannot reuse an id', () => {
    const clock = createClientIdClock({ now: () => 1_000, last: 9_000 });
    expect(clock.next()).toBe('9001');
  });

  it('follows the server clock once it has seen a server timestamp', () => {
    let t = 1_000;
    const clock = createClientIdClock({ now: () => t });
    clock.observe(61_000);
    t = 1_500;
    expect(clock.next()).toBe('61500');
  });

  it('ignores a server timestamp that is not a finite number', () => {
    const clock = createClientIdClock({ now: () => 1_000 });
    clock.observe(Number.NaN);
    expect(clock.next()).toBe('1000');
  });

  it('reports the last id it minted, for persisting', () => {
    const clock = createClientIdClock({ now: () => 1_000, last: 0 });
    clock.next();
    clock.next();
    expect(clock.last).toBe(1_001);
  });
});

describe('client id clock: hostile server timestamps (S2)', () => {
  const DAY = 86_400_000;

  it.each([1e300, Number.MAX_SAFE_INTEGER + 2, 1_000 + 3 * DAY, -5, 1.5e15])('ignores %d, which is not a plausible server clock', (ts) => {
    const clock = createClientIdClock({ now: () => 1_000 + DAY });
    clock.observe(ts);
    expect(clock.next()).toBe(String(1_000 + DAY));
  });

  it('still follows a server clock a few hours away', () => {
    const clock = createClientIdClock({ now: () => DAY });
    clock.observe(DAY + 3_600_000);
    expect(clock.next()).toBe(String(DAY + 3_600_000));
  });

  it('starts from the clock when the persisted high-water mark is not a safe integer', () => {
    const clock = createClientIdClock({ now: () => 1_000, last: 1e300 });
    const id = clock.next();
    expect(id).toBe('1000');
    expect(clock.next()).toBe('1001');
  });
});
