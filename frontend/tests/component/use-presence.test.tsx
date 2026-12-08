import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory/directory-port';
import { PRESENCE_CHUNK, PRESENCE_POLL_MS, usePresence } from '../../src/renderer/features/chat/presentation/conversations/usePresence';

const ok = (online: string[]) => ({ ok: true as const, data: { online } });
const failed = () => ({ ok: false as const, error: { code: 'E_CHAT_UNAVAILABLE' } });

function directory(answer: (users: string[]) => ReturnType<typeof ok> | ReturnType<typeof failed> = () => ok([])) {
  const presence = vi.fn(async ({ users }: { users: string[] }) => answer(users));
  const port = { conversations: vi.fn(), searchUsers: vi.fn(), createConversation: vi.fn(), presence } as unknown as DirectoryPort;
  return { port, presence };
}

const names = (n: number) => Array.from({ length: n }, (_, i) => `u${String(i).padStart(3, '0')}`);
/** Lets pending promises settle without moving the clock. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function setVisibility(state: 'visible' | 'hidden') {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('usePresence', () => {
  it('uses the spec constants', () => {
    expect(PRESENCE_POLL_MS).toBe(20_000);
    expect(PRESENCE_CHUNK).toBe(100);
  });

  it('polls at once on mount and every 20 s', async () => {
    const { port, presence } = directory();
    renderHook(() => usePresence(port, 'alice', ['bob'], true));
    await settle();
    expect(presence).toHaveBeenCalledTimes(1);
    await advance(PRESENCE_POLL_MS);
    expect(presence).toHaveBeenCalledTimes(2);
    await advance(PRESENCE_POLL_MS);
    expect(presence).toHaveBeenCalledTimes(3);
  });

  it('a user is absent until the first answer, then true or false', async () => {
    const { port } = directory(() => ok(['bob']));
    const { result } = renderHook(() => usePresence(port, 'alice', ['bob', 'cy'], true));
    expect(result.current.has('bob')).toBe(false);
    expect(result.current.size).toBe(0);
    await settle();
    expect(result.current.get('bob')).toBe(true);
    expect(result.current.get('cy')).toBe(false);
  });

  it('splits 250 users into three calls of at most 100', async () => {
    const { port, presence } = directory();
    renderHook(() => usePresence(port, 'alice', names(250), true));
    await settle();
    expect(presence.mock.calls.map(([req]) => req.users.length).sort((a, b) => a - b)).toEqual([50, 100, 100]);
    expect(presence.mock.calls.flatMap(([req]) => req.users).sort()).toEqual(names(250));
  });

  it('polls again when the user set changes, but not for the same set in another order', async () => {
    const { port, presence } = directory();
    const { rerender } = renderHook(({ users }) => usePresence(port, 'alice', users, true), { initialProps: { users: ['bob', 'cy'] } });
    await settle();
    expect(presence).toHaveBeenCalledTimes(1);
    rerender({ users: ['cy', 'bob'] });
    await settle();
    expect(presence).toHaveBeenCalledTimes(1);
    rerender({ users: ['bob', 'cy', 'dee'] });
    await settle();
    expect(presence).toHaveBeenCalledTimes(2);
    expect(presence.mock.calls[1]![0].users).toEqual(['bob', 'cy', 'dee']);
  });

  it('asks nobody when there are no direct chats', async () => {
    const { port, presence } = directory();
    renderHook(() => usePresence(port, 'alice', [], true));
    await advance(PRESENCE_POLL_MS * 2);
    expect(presence).not.toHaveBeenCalled();
  });

  it('pauses while the document is hidden and refreshes when it becomes visible', async () => {
    const { port, presence } = directory();
    renderHook(() => usePresence(port, 'alice', ['bob'], true));
    await settle();
    expect(presence).toHaveBeenCalledTimes(1);
    act(() => setVisibility('hidden'));
    await advance(PRESENCE_POLL_MS * 3);
    expect(presence).toHaveBeenCalledTimes(1);
    act(() => setVisibility('visible'));
    await settle();
    expect(presence).toHaveBeenCalledTimes(2);
    await advance(PRESENCE_POLL_MS);
    expect(presence).toHaveBeenCalledTimes(3);
  });

  it('refreshes when online goes false to true, and does not poll a second time on mount while online', async () => {
    const { port, presence } = directory();
    const { rerender } = renderHook(({ online }) => usePresence(port, 'alice', ['bob'], online), { initialProps: { online: false } });
    await settle();
    expect(presence).toHaveBeenCalledTimes(1);
    rerender({ online: true });
    await settle();
    expect(presence).toHaveBeenCalledTimes(2);
    rerender({ online: true });
    await settle();
    expect(presence).toHaveBeenCalledTimes(2);
  });

  it('a failed poll keeps the last answer and sets no false offline', async () => {
    let healthy = true;
    const { port, presence } = directory(() => (healthy ? ok(['bob']) : failed()));
    const { result } = renderHook(() => usePresence(port, 'alice', ['bob'], true));
    await settle();
    expect(result.current.get('bob')).toBe(true);
    healthy = false;
    await advance(PRESENCE_POLL_MS);
    expect(presence).toHaveBeenCalledTimes(2);
    expect(result.current.get('bob')).toBe(true);
    healthy = true;
    await advance(PRESENCE_POLL_MS);
    expect(result.current.get('bob')).toBe(true);
  });

  it('a failed first poll leaves the user absent rather than offline', async () => {
    const { port } = directory(() => failed());
    const { result } = renderHook(() => usePresence(port, 'alice', ['bob'], true));
    await settle();
    expect(result.current.has('bob')).toBe(false);
  });

  it('one failed chunk keeps the last answer for everyone', async () => {
    let broken = false;
    const { port } = directory((users) => (broken && users.includes('u150') ? failed() : ok(['u000'])));
    const { result } = renderHook(() => usePresence(port, 'alice', names(200), true));
    await settle();
    expect(result.current.get('u000')).toBe(true);
    expect(result.current.get('u001')).toBe(false);
    broken = true;
    await advance(PRESENCE_POLL_MS);
    expect(result.current.get('u000')).toBe(true);
    expect(result.current.get('u001')).toBe(false);
  });

  it('an answer for an older user set is dropped', async () => {
    const resolvers: Array<(r: ReturnType<typeof ok>) => void> = [];
    const presence = vi.fn(() => new Promise<ReturnType<typeof ok>>((resolve) => { resolvers.push(resolve); }));
    const port = { presence } as unknown as DirectoryPort;
    const { result, rerender } = renderHook(({ users }) => usePresence(port, 'alice', users, true), { initialProps: { users: ['bob'] } });
    await settle();
    rerender({ users: ['cy'] });
    await settle();
    await act(async () => { resolvers[0]!(ok(['bob'])); });
    expect(result.current.has('bob')).toBe(false);
    await act(async () => { resolvers[1]!(ok(['cy'])); });
    expect(result.current.get('cy')).toBe(true);
  });

  it('stops polling when it unmounts', async () => {
    const { port, presence } = directory();
    const { unmount } = renderHook(() => usePresence(port, 'alice', ['bob'], true));
    await settle();
    unmount();
    await advance(PRESENCE_POLL_MS * 3);
    expect(presence).toHaveBeenCalledTimes(1);
  });

  it('takes the poll interval as an option', async () => {
    const { port, presence } = directory();
    renderHook(() => usePresence(port, 'alice', ['bob'], true, 100));
    await settle();
    await advance(250);
    expect(presence.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
