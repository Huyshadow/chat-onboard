import { describe, expect, it, vi } from 'vitest';
import { AuthError, type TokenSet } from '../../../src/chat/adapters/auth/auth-client';
import { createTokenKeeper } from '../../../src/chat/application/session/token-keeper';

const set = (n: number, accessExpiresIn = 900): TokenSet => ({
  accessToken: `at-${n}`, accessExpiresIn, refreshToken: `rt-${n}`, sessionExpiresIn: 604_800, user: { id: 'alice', displayName: 'Alice' },
});

function setup(initial = set(1), refresh: (rt: string) => Promise<TokenSet> = async () => set(2)) {
  let clock = 0;
  const auth = { refresh: vi.fn(refresh) };
  const rotated: TokenSet[] = [];
  const keeper = createTokenKeeper({ auth, initial, now: () => clock, onRotated: (t) => { rotated.push(t); } });
  return { keeper, auth, rotated, advance: (ms: number) => { clock += ms; } };
}

describe('token keeper', () => {
  it('hands out the current access token while it has more than 60 s left', async () => {
    const t = setup();
    t.advance(839_000); // 61 s left
    expect(await t.keeper.getToken()).toBe('at-1');
    expect(t.auth.refresh).not.toHaveBeenCalled();
  });

  it('getToken refreshes under 60s', async () => {
    const t = setup();
    t.advance(841_000); // 59 s left
    expect(await t.keeper.getToken()).toBe('at-2');
    expect(t.auth.refresh).toHaveBeenCalledWith('rt-1');
    expect(t.keeper.current().refreshToken).toBe('rt-2');
  });

  it('concurrent getToken shares one refresh', async () => {
    let release!: (t: TokenSet) => void;
    const t = setup(set(1, 30), () => new Promise<TokenSet>((resolve) => { release = resolve; }));
    const results = Promise.all([t.keeper.getToken(), t.keeper.getToken(), t.keeper.getToken()]);
    release(set(2));
    expect(await results).toEqual(['at-2', 'at-2', 'at-2']);
    expect(t.auth.refresh).toHaveBeenCalledTimes(1);
  });

  it('onRotated runs before getToken resolves', async () => {
    const order: string[] = [];
    const auth = { refresh: async () => set(2) };
    const keeper = createTokenKeeper({
      auth, initial: set(1, 10), now: () => 0,
      onRotated: async () => { await Promise.resolve(); order.push('persisted'); },
    });
    await keeper.getToken().then(() => order.push('resolved'));
    expect(order).toEqual(['persisted', 'resolved']);
  });

  it('session_ended propagates, and the next call asks again', async () => {
    const t = setup(set(1, 10), async () => { throw new AuthError('session_ended'); });
    await expect(t.keeper.getToken()).rejects.toMatchObject({ code: 'session_ended' });
    await expect(t.keeper.getToken()).rejects.toMatchObject({ code: 'session_ended' });
    expect(t.auth.refresh).toHaveBeenCalledTimes(2);
  });

  it('a failed save is retried before the next token is handed out', async () => {
    let fail = true;
    const saved: string[] = [];
    const keeper = createTokenKeeper({
      auth: { refresh: async () => set(2) }, initial: set(1, 10), now: () => 0,
      onRotated: (t) => { if (fail) throw new Error('disk full'); saved.push(t.refreshToken); },
    });
    await expect(keeper.getToken()).rejects.toThrow('disk full');
    fail = false;
    expect(await keeper.getToken()).toBe('at-2');
    expect(saved).toEqual(['rt-2']);
  });
});
