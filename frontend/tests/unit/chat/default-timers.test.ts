import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import type { FromChat } from '../../../src/chat/adapters/port/port-protocol';
import { createChatRuntime, STORE_RETRY_MS } from '../../../src/chat/runtime';
import { createLogger } from '../../../src/platform/logger';
import { realScheduler } from '../../../src/platform/scheduler';
import { DAL_PORT_ID, fakeDalPort } from '../../helpers/fake-dal-port';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('realScheduler', () => {
  it('runs the callback once after the delay', () => {
    const fn = vi.fn();
    realScheduler(fn, 100);
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('the returned function cancels it', () => {
    const fn = vi.fn();
    const cancel = realScheduler(fn, 100);
    cancel();
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('default timers', () => {
  // The engine's getDifference retry: a retryable failure (503, timeout) waits a backoff on the real clock.
  const unavailable = Object.assign(new Error('unavailable'), { kind: 'unavailable', retryable: true });
  const engineWith = (asked: number[]) => createEngine({
    user: 'bob',
    // The first backoff is then 500 ms.
    random: () => 0.5,
    send: () => undefined,
    persistState: () => undefined,
    changed: () => undefined,
    phase: () => undefined,
    applyUpdates: async () => undefined,
    difference: () => ({
      getDifference: (pts) => { asked.push(pts); return Promise.reject(unavailable); },
      reset: () => undefined,
    }),
  });

  it('the engine retries getDifference on a real timer when no scheduler is injected', async () => {
    const asked: number[] = [];
    const engine = engineWith(asked);
    engine.onConnected();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual([0]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.length).toBeGreaterThan(1);
  });

  it('a getDifference retry that comes due after the connection dropped asks nothing', async () => {
    const asked: number[] = [];
    const engine = engineWith(asked);
    engine.onConnected();
    await vi.advanceTimersByTimeAsync(0);
    engine.onDisconnected();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toEqual([0]);
  });

  it('the chat runtime retries a store that will not open on a real timer when no scheduler is injected', async () => {
    const posts: FromChat[] = [];
    const openStore = vi.fn(async () => {
      throw new Error('no store');
    });
    const runtime = createChatRuntime({ post: (m) => posts.push(m), log: createLogger([]), openStore });
    runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
    runtime.handle({ type: 'start', identity: { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(openStore).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(STORE_RETRY_MS[0]);
    expect(openStore).toHaveBeenCalledTimes(2);
  });
});
