import { describe, expect, it } from 'vitest';
import { createChatHost, RESTART_LADDER_MS, type ChatLink } from '../../../src/main/adapters/chat/chat-host';
import { createLogger } from '../../../src/platform/logger';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

const IDENTITY = { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1' as const, port: 7001 }] };

function setup() {
  const clock = createFakeScheduler();
  const exits: ((code: number) => void)[] = [];
  let spawned = 0;
  const host = createChatHost({
    spawn: () => {
      spawned++;
      const link: ChatLink = { post: () => undefined, onMessage: () => undefined, onExit: (l) => { exits.push(l); }, kill: () => undefined };
      return link;
    },
    log: createLogger([() => undefined]),
    getToken: async () => 'token',
    schedule: clock.schedule,
    now: () => clock.now(),
  });
  return { host, clock, crash: () => exits.at(-1)!(1), spawned: () => spawned };
}

describe('chat host restart (v1/2 Task 9)', () => {
  it('restart backoff 1, 2, 5 s', async () => {
    expect(RESTART_LADDER_MS).toEqual([1_000, 2_000, 5_000]);
    const t = setup();
    await t.host.configure({ identity: IDENTITY });
    expect(t.spawned()).toBe(1);
    for (const [n, wait] of [[2, 1_000], [3, 2_000], [4, 5_000]] as const) {
      t.crash();
      expect(t.host.status()).toMatchObject({ state: 'offline', engine: null });
      t.clock.advance(wait - 1);
      expect(t.spawned()).toBe(n - 1);
      t.clock.advance(1);
      expect(t.spawned()).toBe(n);
    }
    // The fourth crash inside the minute trips the breaker: no restart, chat is unavailable until the next sign-in.
    t.crash();
    t.clock.advance(60_000);
    expect(t.spawned()).toBe(4);
    expect(t.host.status().state).toBe('unavailable');
  });

  it('a new engine re-arms the window: ENGINE_READY of the old one is dropped when it dies', async () => {
    const delivered: ((raw: unknown) => void)[] = [];
    const clock = createFakeScheduler();
    const exits: ((code: number) => void)[] = [];
    const host = createChatHost({
      spawn: () => ({ post: () => undefined, onMessage: (l) => { delivered.push(l); }, onExit: (l) => { exits.push(l); }, kill: () => undefined }),
      log: createLogger([() => undefined]), getToken: async () => 'token', schedule: clock.schedule, now: () => clock.now(),
    });
    await host.configure({ identity: IDENTITY });
    delivered.at(-1)!({ type: 'engineReady', last: 7, serverOffset: 0, unsent: [] });
    delivered.at(-1)!({ type: 'sendState', convId: 3, pending: 2, sendState: 'sending' });
    expect(host.status()).toMatchObject({ engine: { readyId: 1, last: 7 }, sends: [{ convId: 3, pending: 2, sendState: 'sending' }] });
    // A RATE_LIMITED carries its retry_after to the window (v1/6 toast, R3).
    delivered.at(-1)!({ type: 'sendState', convId: 3, pending: 2, sendState: 'rate_limited', retryAfterMs: 4_000 });
    expect(host.status()).toMatchObject({ sends: [{ convId: 3, pending: 2, sendState: 'rate_limited', retryAfterMs: 4_000 }] });
    exits.at(-1)!(1);
    expect(host.status()).toMatchObject({ engine: null, sends: [] });
    clock.advance(1_000);
    delivered.at(-1)!({ type: 'engineReady', last: 9, serverOffset: 0, unsent: [] });
    expect(host.status()).toMatchObject({ engine: { readyId: 2, last: 9 } });
  });
});
