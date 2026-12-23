import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OFFLINE_SHOW_MS, useFirstCatchUp } from '../../src/renderer/features/chat/presentation/conversations/useFirstCatchUp';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('useFirstCatchUp', () => {
  it('waits through connecting and syncing, then shows once getDifference is done', () => {
    const { result, rerender } = renderHook(({ state }) => useFirstCatchUp(state), { initialProps: { state: 'connecting' as string | undefined } });
    expect(result.current).toBe(false);
    rerender({ state: 'syncing' });
    act(() => { vi.advanceTimersByTime(OFFLINE_SHOW_MS * 2); });
    expect(result.current).toBe(false);
    rerender({ state: 'online' });
    expect(result.current).toBe(true);
  });

  it('never hides the list again on a later reconnect', () => {
    const { result, rerender } = renderHook(({ state }) => useFirstCatchUp(state), { initialProps: { state: 'online' } });
    rerender({ state: 'syncing' });
    expect(result.current).toBe(true);
  });

  it('shows the stored list when the start stays offline, but not on a brief offline before connecting', () => {
    const { result, rerender } = renderHook(({ state }) => useFirstCatchUp(state), { initialProps: { state: 'offline' } });
    act(() => { vi.advanceTimersByTime(OFFLINE_SHOW_MS - 1); });
    rerender({ state: 'connecting' });
    act(() => { vi.advanceTimersByTime(OFFLINE_SHOW_MS); });
    expect(result.current).toBe(false);
    rerender({ state: 'offline' });
    act(() => { vi.advanceTimersByTime(OFFLINE_SHOW_MS); });
    expect(result.current).toBe(true);
  });

  it('shows at once when the sync cannot run (a failed sync, a full store)', () => {
    const { result } = renderHook(() => useFirstCatchUp('sync_failed'));
    expect(result.current).toBe(true);
  });
});
