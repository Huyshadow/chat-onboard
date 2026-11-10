import { describe, expect, it } from 'vitest';
import { createDesktopChatSession } from '../../../src/main/application/chat-session';
import type { DesktopSessionDeps, KeyResult } from '../../../src/main/application/chat-session-ports';
import { ChatSessionError, type ChatTarget, type DatabaseOpenCode } from '../../../src/shared/domain/chat-session-domain';

const alice = { user: 'alice' };
const bob = { user: 'bob' };

function fixture() {
  let saved: ChatTarget | null = null;
  let devices = 0;
  const actions: string[] = [];
  const retargets: string[] = [];
  const announced = { count: 0 };
  const account = { restored: null as { user: { id: string } } | null, loginError: null as (Error & { code?: string }) | null, logoutNotice: null as string | null };
  const gate = { beforeSave: null as ((value: ChatTarget | null) => Promise<void>) | null };
  const state = {
    key: { status: 'ok', key: {} } as KeyResult,
    keyError: null as (Error & { code?: string }) | null,
    open: { ok: true } as { ok: boolean; code?: DatabaseOpenCode },
    down: false,
    cleared: true,
  };
  const deps: DesktopSessionDeps = {
    storeDir: (t) => `/store/${t.user}@${t.device}`,
    keys: {
      load: async () => { actions.push('key'); if (state.keyError) throw state.keyError; return state.key; },
      reset: async () => { actions.push('reset'); state.key = { status: 'ok', key: {} }; return 'reset-dir'; },
    },
    database: {
      open: async (request) => { actions.push(request ? 'open' : 'close'); return request ? state.open : { ok: true }; },
      unavailable: () => state.down,
      clearDrafts: async () => ({ cleared: state.cleared }),
    },
    worker: {
      start: async () => { actions.push('start'); },
      stop: async () => { actions.push('stop'); },
      status: () => ({ state: 'off', node: null, pending: 0 }),
    },
    settings: {
      current: () => saved,
      save: async (value) => { await gate.beforeSave?.(value); saved = value; },
    },
    retargetDal: () => { retargets.push(saved?.user ?? 'none'); },
    announce: () => { announced.count += 1; },
    newDevice: () => `device-${++devices}`,
    servers: [{ host: '127.0.0.1', port: 7001 }, { host: '127.0.0.1', port: 7002 }],
    auth: {
      restore: async () => { actions.push('restore'); return account.restored; },
      login: async (login, _password, device) => { actions.push(`login:${device}`); if (account.loginError) throw account.loginError; return { user: { id: login } }; },
      logout: async () => { actions.push('logout'); return { notice: account.logoutNotice }; },
    },
    log: { warn: () => {}, error: () => {} },
  };
  return { deps, state, account, actions, retargets, announced, gate, saved: () => saved, session: createDesktopChatSession(deps) };
}

describe('desktop chat session: sign-in and blocked states', () => {
  it('opens the key and an empty database before starting the worker', async () => {
    const f = fixture();
    await f.session.configure(alice);
    expect(f.actions).toEqual(['key', 'open', 'start']);
    expect(f.session.status()).toMatchObject({ user: 'alice', state: 'off' });
  });

  it('status carries the device of the current target', async () => {
    const f = fixture();
    expect(f.session.status().device).toBeNull();
    f.deps.newDevice = () => 'electron-abc';
    await f.session.configure(bob);
    expect(f.session.status().device).toBe('electron-abc');
  });

  it('an unavailable key store blocks the worker and closes the database', async () => {
    const f = fixture();
    f.state.keyError = Object.assign(new Error('denied'), { code: 'EACCES' });
    await f.session.configure(alice);
    expect(f.actions).toEqual(['key', 'close']);
    expect(f.session.status().state).toBe('keystore_unavailable');
  });

  it('a lost key blocks the worker until the data is reset, then signs in again', async () => {
    const f = fixture();
    f.state.key = { status: 'lost' };
    await f.session.configure(alice);
    expect(f.session.status().state).toBe('key_lost');
    f.actions.length = 0;
    await f.session.reset();
    expect(f.actions).toEqual(['stop', 'close', 'reset', 'key', 'open', 'start']);
    expect(f.session.status().state).toBe('off');
  });

  it('a database that rejects the key reports key_lost, not a database failure', async () => {
    const f = fixture();
    f.state.open = { ok: false, code: 'E_DB_KEY' };
    await f.session.configure(alice);
    expect(f.session.status().state).toBe('key_lost');
    expect(f.actions).not.toContain('start');
  });

  it('a lost key outranks a database that is also down', async () => {
    const f = fixture();
    f.state.key = { status: 'lost' };
    await f.session.configure(alice);
    f.state.down = true;
    expect(f.session.status().state).toBe('key_lost');
  });

  it.each([
    ['E_DB_NEWER', 'db_newer'],
    ['E_DB_OPEN_FAILED', 'db_failed'],
    ['E_DB_IMPORT_INCOMPLETE', 'db_failed'],
  ] as const)('a database refusing with %s reads as %s once it is down', async (code, expected) => {
    const f = fixture();
    f.state.open = { ok: false, code };
    await f.session.configure(alice);
    expect(f.session.status().state).not.toBe(expected);
    f.state.down = true;
    expect(f.session.status().state).toBe(expected);
    expect(f.actions).not.toContain('start');
  });

  it('a database that is down with no recorded failure reads as unavailable; signed out it reads as the worker', () => {
    const f = fixture();
    f.state.down = true;
    expect(f.session.status().state).toBe('off');
    return f.session.configure(alice).then(() => expect(f.session.status().state).toBe('unavailable'));
  });
});

describe('desktop chat session: configure races and reset', () => {
  it('sign-out while the database is opening prevents the obsolete identity from starting', async () => {
    const f = fixture();
    let release!: () => void;
    let entered!: () => void;
    const opening = new Promise<void>((resolve) => { entered = resolve; });
    const open = f.deps.database.open;
    f.deps.database.open = async (request) => {
      if (request) { entered(); await new Promise<void>((resolve) => { release = resolve; }); }
      return open(request);
    };
    const signIn = f.session.configure(alice);
    await opening;
    const signOut = f.session.configure(null);
    release();
    await Promise.all([signIn, signOut]);
    expect(f.actions).not.toContain('start');
    expect(f.session.status().user).toBeNull();
  });

  it('a configure that arrives during the settings write supersedes the one being written', async () => {
    const f = fixture();
    let release!: () => void;
    let writing!: () => void;
    const entered = new Promise<void>((resolve) => { writing = resolve; });
    f.gate.beforeSave = async (value) => {
      if (value?.user !== 'alice') return;
      writing();
      await new Promise<void>((resolve) => { release = resolve; });
    };
    const first = f.session.configure(alice);
    await entered;
    const second = f.session.configure(bob);
    release();
    await Promise.all([first, second]);
    expect(f.actions).toEqual(['key', 'open', 'key', 'open', 'start']);
    expect(f.retargets).toEqual(['bob']);
    expect(f.session.status().user).toBe('bob');
  });

  it('keeps the device for the same user and mints one for another', async () => {
    const f = fixture();
    await f.session.configure(alice);
    expect(f.saved()?.device).toBe('device-1');
    await f.session.configure(alice);
    expect(f.saved()?.device).toBe('device-1');
    await f.session.configure(bob);
    expect(f.saved()?.device).toBe('device-2');
  });

  it('reset refuses when nothing is configured or the data opens normally', async () => {
    const f = fixture();
    await expect(f.session.reset()).rejects.toEqual(new ChatSessionError('not_configured'));
    await f.session.configure(alice);
    await expect(f.session.reset()).rejects.toEqual(new ChatSessionError('not_resettable'));
  });

  it('sign-out clears drafts first, flags an incomplete cleanup and a later sign-in drops the flag', async () => {
    const f = fixture();
    await f.session.configure(alice);
    f.state.cleared = false;
    f.actions.length = 0;
    await f.session.configure(null);
    expect(f.actions).toEqual(['stop', 'close']);
    expect(f.session.status()).toMatchObject({ user: null, storageWarning: 'draft_cleanup_incomplete' });
    await f.session.configure(alice);
    expect(f.session.status().storageWarning).toBeUndefined();
  });

  it('sign-out hands the previous identity to the cleanup port', async () => {
    const f = fixture();
    const gone: ChatTarget[] = [];
    f.deps.signedOut = async (previous) => { gone.push(previous); };
    await f.session.configure(alice);
    await f.session.configure(null);
    expect(gone).toEqual([{ ...alice, device: 'device-1' }]);
  });
});

describe('desktop chat session: resume, restart and port publication', () => {
  it('tryAgain signs the saved identity in again and does nothing when signed out', async () => {
    const f = fixture();
    await f.session.tryAgain();
    expect(f.actions).toEqual([]);
    await f.session.configure(alice);
    f.actions.length = 0;
    await f.session.tryAgain();
    expect(f.actions).toEqual(['stop', 'key', 'open', 'start']);
  });

  it('a database that opens by itself after a failed open starts the idle worker and clears the failure', async () => {
    const f = fixture();
    f.state.open = { ok: false, code: 'E_DB_OPEN_FAILED' };
    await f.session.configure(alice);
    f.state.down = true;
    expect(f.session.status().state).toBe('db_failed');
    f.actions.length = 0;
    const before = f.announced.count;
    f.state.down = false;
    f.session.databaseState(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.actions).toEqual(['start']);
    expect(f.session.dalReady()).toBe(true);
    expect(f.retargets).toEqual(['alice']);
    expect(f.announced.count).toBe(before + 1);
    // The recorded failure is gone: a later outage reads as plain unavailable, not db_failed.
    f.state.down = true;
    expect(f.session.status().state).toBe('unavailable');
  });

  it('does not accept an old recovered database when a newer settings save fails', async () => {
    const f = fixture();
    f.state.open = { ok: false, code: 'E_DB_OPEN_FAILED' };
    await f.session.configure(alice);
    let settings = f.saved();
    let reject!: (reason: Error) => void;
    let entered!: () => void;
    const saving = new Promise<void>((resolve) => { entered = resolve; });
    f.deps.settings.current = () => settings;
    f.deps.settings.save = async (value) => {
      settings = value; // Ordinary settings writes retain the new in-memory view on failure.
      entered();
      await new Promise<void>((_resolve, fail) => { reject = fail; });
    };
    const configured = f.session.configure(bob);
    const failed = expect(configured).rejects.toThrow('disk full');
    await saving;
    f.session.databaseState(true); // Alice's original DB target recovers while Bob's settings save waits.
    reject(new Error('disk full'));
    await failed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.actions).not.toContain('start');
    expect(f.retargets).toEqual([]);
    expect(f.session.dalReady()).toBe(false);
  });

  it('a database state change starts nothing while a key blocks, the worker already runs, or the database is not open', async () => {
    const blocked = fixture();
    blocked.state.key = { status: 'lost' };
    await blocked.session.configure(alice);
    const running = fixture();
    await running.session.configure(alice);
    const failed = fixture();
    failed.state.open = { ok: false, code: 'E_DB_OPEN_FAILED' };
    await failed.session.configure(alice);
    for (const [f, open] of [[blocked, true], [running, true], [failed, false]] as const) {
      f.actions.length = 0;
      f.session.databaseState(open);
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.actions).toEqual([]);
    }
  });

  it('a database state change during a pending configure does not start the previous identity', async () => {
    const f = fixture();
    f.state.open = { ok: false, code: 'E_DB_OPEN_FAILED' };
    await f.session.configure(alice);
    let release!: () => void;
    f.gate.beforeSave = async () => { await new Promise<void>((resolve) => { release = resolve; }); };
    f.state.open = { ok: true };
    const next = f.session.configure(bob);
    f.actions.length = 0;
    f.session.databaseState(true);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await next;
    expect(f.actions.filter((a) => a === 'start')).toHaveLength(1);
    expect(f.session.status().user).toBe('bob');
  });

  it('publishes database ports only for an accepted configuration and revokes them when another is called', async () => {
    const f = fixture();
    expect(f.session.dalReady()).toBe(false);
    await f.session.configure(alice);
    expect(f.session.dalReady()).toBe(true);
    let release!: () => void;
    f.gate.beforeSave = async () => { await new Promise<void>((resolve) => { release = resolve; }); };
    const next = f.session.configure(bob);
    expect(f.session.dalReady()).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await next;
    expect(f.session.dalReady()).toBe(true);
  });

  it('never publishes ports when the key or database blocks the sign-in', async () => {
    const f = fixture();
    f.state.key = { status: 'lost' };
    await f.session.configure(alice);
    expect(f.session.dalReady()).toBe(false);
    expect(f.retargets).toEqual([]);
  });
});

describe('desktop chat session: account sign-in', () => {
  it('login opens the store for the returned user, on the device it signed in with', async () => {
    const f = fixture();
    await f.session.login('alice', 'pw');
    expect(f.actions).toEqual(['login:device-1', 'key', 'open', 'start']);
    expect(f.saved()).toEqual({ user: 'alice', device: 'device-1' });
    expect(f.session.status()).toMatchObject({ user: 'alice', state: 'off' });
  });

  it('login keeps the install\'s device, also for another account (the stores differ by user); a sign-out forgets it', async () => {
    const f = fixture();
    await f.session.login('alice', 'pw');
    await f.session.login('alice', 'pw');
    expect(f.actions.filter((a) => a.startsWith('login:'))).toEqual(['login:device-1', 'login:device-1']);
    await f.session.login('bob', 'pw');
    expect(f.saved()).toEqual({ user: 'bob', device: 'device-1' });
    await f.session.logout();
    await f.session.login('bob', 'pw');
    expect(f.saved()).toEqual({ user: 'bob', device: 'device-2' });
  });

  it('a refused login opens nothing and leaves the saved identity alone', async () => {
    const f = fixture();
    await f.session.login('alice', 'pw');
    f.actions.length = 0;
    f.account.loginError = Object.assign(new Error('auth invalid_credentials'), { code: 'invalid_credentials' });
    await expect(f.session.login('alice', 'nope')).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(f.actions).toEqual(['login:device-1']);
    expect(f.saved()).toEqual({ user: 'alice', device: 'device-1' });
  });

  it('logout keeps the database files and tells the account service', async () => {
    const f = fixture();
    await f.session.login('alice', 'pw');
    f.actions.length = 0;
    f.account.logoutNotice = 'Signed out on this device only.';
    await expect(f.session.logout()).resolves.toEqual({ notice: 'Signed out on this device only.' });
    expect(f.actions).toEqual(['stop', 'close', 'logout']);
    expect(f.actions).not.toContain('reset');
    expect(f.saved()).toBeNull();
    expect(f.session.status().user).toBeNull();
  });

  it('resume shows login when nothing is remembered, and forgets the saved identity', async () => {
    const f = fixture();
    await f.session.configure(alice);
    f.actions.length = 0;
    await f.session.resume();
    expect(f.actions).toEqual(['restore']);
    expect(f.saved()).toBeNull();
    expect(f.session.status().user).toBeNull();
  });

  it('resume opens the remembered session for the saved identity', async () => {
    const f = fixture();
    await f.session.configure(alice);
    f.account.restored = { user: { id: 'alice' } };
    f.actions.length = 0;
    await f.session.resume();
    expect(f.actions).toEqual(['restore', 'stop', 'key', 'open', 'start']);
    expect(f.session.status()).toMatchObject({ user: 'alice' });
  });

  it('a remembered session for another user than the saved identity is ended, not adopted', async () => {
    const f = fixture();
    await f.session.configure(alice);
    f.account.restored = { user: { id: 'bob' } };
    f.actions.length = 0;
    await f.session.resume();
    expect(f.actions).toEqual(['restore', 'logout']);
    expect(f.saved()).toBeNull();
    expect(f.session.status().user).toBeNull();
  });

  it('session_ended from the worker token request shows login with the session-ended state', async () => {
    const f = fixture();
    await f.session.login('alice', 'pw');
    f.actions.length = 0;
    await f.session.sessionEnded();
    expect(f.actions).toEqual(['stop', 'close']);
    expect(f.saved()).toBeNull();
    expect(f.session.status()).toMatchObject({ state: 'signedOut', user: null });
    await f.session.login('alice', 'pw');
    expect(f.session.status().state).toBe('off');
  });

  it('hands the worker every chat server, in order', async () => {
    const f = fixture();
    const started: unknown[] = [];
    f.deps.worker.start = async (endpoint) => { started.push(endpoint); };
    await f.session.login('alice', 'pw');
    expect(started).toEqual([{ user: 'alice', device: 'device-1', servers: [{ host: '127.0.0.1', port: 7001 }, { host: '127.0.0.1', port: 7002 }] }]);
  });
});
