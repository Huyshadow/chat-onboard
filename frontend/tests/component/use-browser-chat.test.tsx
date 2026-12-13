import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserChatAccess } from '@renderer/features/chat/application/access/chat-access';
import { useBrowserChat } from '@renderer/features/chat/presentation/shell/state/useBrowserChat';

const snapshotOf = (user: string, conversations: number[] = []): ChatViewSnapshot => ({ state: 'online', user, server: 'localhost:7001', node: 'cs', conversations, messages: [] });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function access(answer: (convId: number | undefined) => Promise<ChatViewSnapshot> = async () => snapshotOf('alice')) {
  const snapshot = vi.fn(answer);
  const catalogue = new Set<() => void>();
  const port: BrowserChatAccess = {
    kind: 'browser', snapshot, action: vi.fn(async () => snapshotOf('alice')), loaded: () => [],
    onReactsChanged: (cb) => { catalogue.add(cb); return () => { catalogue.delete(cb); }; },
  };
  return { port, snapshot, reactsChanged: () => { for (const cb of [...catalogue]) cb(); } };
}

/** Lets pending promises settle without moving the clock. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useBrowserChat', () => {
  it('polls at once and every pollMs', async () => {
    const { port, snapshot } = access();
    renderHook(() => useBrowserChat(port, 500));
    await settle();
    expect(snapshot).toHaveBeenCalledTimes(1);
    await advance(500);
    expect(snapshot).toHaveBeenCalledTimes(2);
    await advance(500);
    expect(snapshot).toHaveBeenCalledTimes(3);
  });

  it('a catalogue update is read at once, not at the next poll; the loop then keeps its pace', async () => {
    const { port, snapshot, reactsChanged } = access();
    renderHook(() => useBrowserChat(port, 500));
    await settle();
    expect(snapshot).toHaveBeenCalledTimes(1);
    await advance(100);
    reactsChanged();
    await settle();
    expect(snapshot).toHaveBeenCalledTimes(2);
    // The next timed poll is pollMs after this one (one loop, not two).
    await advance(499);
    expect(snapshot).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(snapshot).toHaveBeenCalledTimes(3);
  });

  it('a catalogue update during a poll reads once more when it ends, never two polls at once', async () => {
    const gate = deferred<ChatViewSnapshot>();
    let calls = 0;
    const { port, snapshot, reactsChanged } = access(() => { calls += 1; return calls === 1 ? gate.promise : Promise.resolve(snapshotOf('alice')); });
    renderHook(() => useBrowserChat(port, 500));
    await settle();
    reactsChanged();
    reactsChanged();
    await settle();
    expect(snapshot).toHaveBeenCalledTimes(1);
    await act(async () => { gate.resolve(snapshotOf('alice')); });
    await settle();
    expect(snapshot).toHaveBeenCalledTimes(2);
    await advance(500);
    expect(snapshot).toHaveBeenCalledTimes(3);
  });

  it('a new selection is fetched at once', async () => {
    const { port, snapshot } = access(async () => snapshotOf('alice', [5]));
    const { result } = renderHook(() => useBrowserChat(port, 500));
    await settle();
    act(() => result.current.select(5));
    await settle();
    expect(snapshot).toHaveBeenLastCalledWith(5);
    expect(result.current.view.selected).toBe(5);
  });

  it('a selection the directory knows survives a snapshot without it', async () => {
    const { port } = access();
    const { result } = renderHook(() => useBrowserChat(port, 500));
    await settle();
    act(() => result.current.setDirectoryIds(new Set([5])));
    act(() => result.current.select(5));
    await settle();
    expect(result.current.view.selected).toBe(5);
  });

  it('a selection neither the snapshot nor the directory knows is cleared', async () => {
    const { port } = access();
    const { result } = renderHook(() => useBrowserChat(port, 500));
    await settle();
    act(() => result.current.select(5));
    await settle();
    expect(result.current.view.selected).toBeUndefined();
  });

  it('a new access disposes the old coordinator and drops its in-flight poll', async () => {
    const stale = deferred<ChatViewSnapshot>();
    const first = access(() => stale.promise);
    const second = access(() => new Promise<ChatViewSnapshot>(() => {}));
    const { result, rerender } = renderHook(({ port }) => useBrowserChat(port, 500), { initialProps: { port: first.port } });
    await settle();
    expect(first.snapshot).toHaveBeenCalledTimes(1);
    const before = result.current.view;
    rerender({ port: second.port });
    await settle();
    stale.resolve(snapshotOf('mallory'));
    await settle();
    expect(result.current.view).toBe(before);
    expect(second.snapshot).toHaveBeenCalledTimes(1);
  });

  it('unmounting stops polling', async () => {
    const { port, snapshot } = access();
    const { unmount } = renderHook(() => useBrowserChat(port, 500));
    await settle();
    expect(snapshot).toHaveBeenCalledTimes(1);
    unmount();
    await advance(5000);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it('act reaches the coordinator and says whether the bridge accepted it', async () => {
    const { port } = access();
    const { result } = renderHook(() => useBrowserChat(port, 500));
    await settle();
    let accepted: boolean | undefined;
    await act(async () => { accepted = await result.current.act({ type: 'configure', user: 'alice' }); });
    expect(accepted).toBe(true);
    expect(port.action).toHaveBeenCalledWith({ type: 'configure', user: 'alice' }, undefined);
  });
});
