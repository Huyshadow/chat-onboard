import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import { FrameType } from '../../../src/chat/adapters/server/frame';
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
  it('the engine restarts catch-up on a real timer when no scheduler is injected', () => {
    const sent: number[] = [];
    const engine = createEngine({
      user: 'bob',
      random: () => 0,
      send: (type) => sent.push(type),
      persistMessage: () => undefined,
      persistState: () => undefined,
      changed: () => undefined,
      phase: () => undefined,
    });
    engine.onConnected();
    expect(sent).toEqual([FrameType.Inbox]);
    engine.handle(FrameType.Error, { code: 'retry' });
    expect(sent).toEqual([FrameType.Inbox]);
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([FrameType.Inbox, FrameType.Inbox]);
  });

  it('the engine cancels a pending catch-up restart on a real timer when the connection drops', () => {
    const sent: number[] = [];
    const engine = createEngine({
      user: 'bob',
      random: () => 0,
      send: (type) => sent.push(type),
      persistMessage: () => undefined,
      persistState: () => undefined,
      changed: () => undefined,
      phase: () => undefined,
    });
    engine.onConnected();
    engine.handle(FrameType.Error, { code: 'retry' });
    engine.onDisconnected();
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([FrameType.Inbox]);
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
