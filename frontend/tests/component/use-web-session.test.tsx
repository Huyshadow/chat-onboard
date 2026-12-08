import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_ENDED } from '@shared/domain/auth-copy';
import type { WebAccount, WebAuthApi } from '@renderer/features/chat/adapters/web/auth-api';
import type { BrowserAction, BrowserChatCoordinator } from '@renderer/features/chat/application/access/browser-chat';
import { useWebSession, type WebSessionInput } from '@renderer/features/chat/presentation/hooks/useWebSession';

const ALICE: WebAccount = { id: 'alice', displayName: 'Alice' };
const SIGNED_OUT = { user: null, notice: null };

/** Lets pending promises settle without moving the clock. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function setup(session: WebAuthApi['session'] = async () => SIGNED_OUT) {
  const auth: WebAuthApi = {
    session: vi.fn(session),
    login: vi.fn(async () => ALICE),
    logout: vi.fn(async () => ({ notice: null })),
  };
  const coordinatorAct = vi.fn<(action: BrowserAction) => Promise<boolean>>(async () => true);
  const coordinator = { act: coordinatorAct } as unknown as BrowserChatCoordinator;
  const pageAct = vi.fn<(action: BrowserAction) => Promise<boolean>>(async () => true);
  const input = (snapshot: WebSessionInput['snapshot'] = { user: null, notice: null }): WebSessionInput => ({ auth, coordinator, act: pageAct, snapshot });
  const signOuts = () => coordinatorAct.mock.calls.filter(([action]) => action.type === 'signOut');
  return { auth, coordinatorAct, pageAct, input, signOuts };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useWebSession', () => {
  it('restores a signed-in account and configures the coordinator', async () => {
    const { coordinatorAct, input } = setup(async () => ({ user: ALICE, notice: null }));
    const { result } = renderHook(() => useWebSession(input()));
    await settle();
    expect(result.current.account).toEqual(ALICE);
    expect(coordinatorAct).toHaveBeenCalledWith({ type: 'configure', user: ALICE.id });
  });

  it('says why a restored session ended', async () => {
    const { input } = setup(async () => ({ user: null, notice: SESSION_ENDED }));
    const { result } = renderHook(() => useWebSession(input()));
    await settle();
    expect(result.current.notice).toBe(SESSION_ENDED);
    expect(result.current.loading).toBeNull();
  });

  it('retries every 2 s and says Reconnecting… while the bridge is down', async () => {
    const { auth, input } = setup(async () => { throw new Error('down'); });
    const { result } = renderHook(() => useWebSession(input()));
    await settle();
    expect(result.current.loading).toBe('Reconnecting…');
    expect(auth.session).toHaveBeenCalledTimes(1);
    await advance(2000);
    expect(auth.session).toHaveBeenCalledTimes(2);
    await advance(2000);
    expect(auth.session).toHaveBeenCalledTimes(3);
    expect(result.current.account).toBeNull();
  });

  it('unmounting during a retry stops it', async () => {
    const { auth, input } = setup(async () => { throw new Error('down'); });
    const { unmount } = renderHook(() => useWebSession(input()));
    await settle();
    expect(auth.session).toHaveBeenCalledTimes(1);
    unmount();
    await advance(10_000);
    expect(auth.session).toHaveBeenCalledTimes(1);
  });

  it('endSession retries signOut up to 5 times, 200 ms apart', async () => {
    const { auth, coordinatorAct, input, signOuts } = setup();
    coordinatorAct.mockResolvedValue(false);
    const { result } = renderHook(() => useWebSession(input()));
    await settle();
    act(() => result.current.endSession());
    await settle();
    expect(signOuts()).toHaveLength(1);
    await advance(800);
    expect(signOuts()).toHaveLength(5);
    expect(result.current.notice).toBeNull();
    await advance(2000);
    expect(signOuts()).toHaveLength(5);
    expect(result.current.notice).toBe(SESSION_ENDED);
    expect(auth.logout).toHaveBeenCalledTimes(1);
  });

  it('endSession while running is ignored', async () => {
    const { auth, coordinatorAct, input, signOuts } = setup();
    let finish!: (accepted: boolean) => void;
    coordinatorAct.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useWebSession(input()));
    await settle();
    act(() => {
      result.current.endSession();
      result.current.endSession();
    });
    finish(true);
    await settle();
    expect(signOuts()).toHaveLength(1);
    expect(auth.logout).toHaveBeenCalledTimes(1);
  });

  it('a snapshot ended by the service drops the cookie', async () => {
    const { auth, input } = setup(async () => ({ user: ALICE, notice: null }));
    const { result, rerender } = renderHook(({ snapshot }) => useWebSession(input(snapshot)), { initialProps: { snapshot: { user: 'alice', notice: null as string | null } } });
    await settle();
    expect(result.current.account).toEqual(ALICE);
    expect(auth.logout).not.toHaveBeenCalled();
    rerender({ snapshot: { user: null as unknown as string, notice: SESSION_ENDED } });
    await settle();
    expect(auth.logout).toHaveBeenCalledTimes(1);
    expect(result.current.account).toBeNull();
  });

  it('signIn failure shows the message', async () => {
    const { auth, input } = setup();
    vi.mocked(auth.login).mockRejectedValue(new Error('Wrong password.'));
    const { result } = renderHook(() => useWebSession(input()));
    await settle();
    await act(async () => { await result.current.signIn('alice', 'nope'); });
    expect(result.current.loginError).toBe('Wrong password.');
    expect(result.current.account).toBeNull();
    expect(result.current.signingIn).toBe(false);
  });

  it('signIn success sets the account', async () => {
    const { auth, pageAct, input } = setup();
    const { result } = renderHook(() => useWebSession(input()));
    await settle();
    await act(async () => { await result.current.signIn('alice', 'secret'); });
    expect(auth.login).toHaveBeenCalledWith('alice', 'secret');
    expect(pageAct).toHaveBeenCalledWith({ type: 'configure', user: ALICE.id });
    expect(result.current.account).toEqual(ALICE);
    expect(result.current.loginError).toBeNull();
  });
});
