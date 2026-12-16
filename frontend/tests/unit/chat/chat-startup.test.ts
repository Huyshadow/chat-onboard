import { describe, expect, it, vi } from 'vitest';
import { makeChatHandlers, type ChatHandlerDeps } from '../../../src/main/adapters/ipc/handlers/chat';
import { createLogger } from '../../../src/platform/logger';
import type { ChatSettings } from '../../../src/shared/ipc/channels/settings';

const log = createLogger([]);
const ctx = { correlationId: '99999999-0000-4000-8000-000000000001', senderId: 1, signal: new AbortController().signal, log };
function fixture() {
  let chat: ChatSettings | null = null;
  const actions: string[] = [];
  const retargets: string[] = [];
  const gate = { beforeSet: null as ((value: ChatSettings | null) => Promise<void>) | null };
  const deps = {
    log, userDataDir: '/tmp/startup',
    settings: { view: () => ({ settings: { chat } }), setChat: async (value: ChatSettings | null) => { await gate.beforeSet?.(value); chat = value; } },
    keys: { load: async () => { actions.push('key'); return { status: 'ok', key: Buffer.alloc(32) }; }, reset: async () => '' },
    db: { open: async (target: unknown) => { actions.push(target ? 'open' : 'close'); return { ok: true }; }, state: () => 'open', onState: () => () => {}, clearDrafts: async () => ({ cleared: true }) },
    host: { configure: async (target: unknown) => { actions.push(target ? 'start' : 'stop'); }, status: () => ({ state: 'off', node: null, pending: 0, mediaBase: null }), request: async () => ({ ok: false, code: 'E_CHAT_UNAVAILABLE' }) },
    ports: { openWindowLink: () => false, retargetDal: () => { retargets.push(chat?.user ?? 'none'); } },
    files: { pickFile: async () => null, pickSavePath: async () => null, stat: async () => ({ isFile: () => true, size: 1 }), copy: async () => {} },
    media: { resolve: async () => null }, newDevice: () => 'device-a',
    auth: { restore: async () => ({ user: { id: 'alice', displayName: 'Alice' } }), login: async (login: string) => ({ user: { id: login, displayName: login } }), logout: async () => ({ notice: null }) },
    servers: [{ host: '127.0.0.1', port: 7001 }],
    directory: { search: async () => ({ users: [], total: 0 }), create: async () => ({ convId: 1, kind: 'direct', title: null, created: true }), list: async () => [], presence: async () => [] },
  } as unknown as ChatHandlerDeps;
  return { deps, actions, retargets, gate, handlers: makeChatHandlers(deps) };
}
describe('direct SQLite chat startup', () => {
  it('opens the key and empty database before starting chat', async () => {
    const f = fixture();
    await f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    expect(f.actions).toEqual(['key', 'open', 'start']);
  });
  it('mints an electron-<uuid> device on a first sign-in, and the auth call carries the same one', async () => {
    const f = fixture();
    delete (f.deps as { newDevice?: unknown }).newDevice;
    const calls: string[] = [];
    f.deps.auth.login = async (login: string, _password: string, deviceId: string) => { calls.push(deviceId); return { user: { id: login, displayName: login } }; };
    const handlers = makeChatHandlers(f.deps);
    await handlers.login({ login: 'alice', password: 'pw' }, ctx);
    expect(calls[0]).toMatch(/^electron-[0-9a-f-]{36}$/);
    expect(f.deps.settings.view().settings.chat).toEqual({ user: 'alice', device: calls[0] });
  });
  it('a Server field naming another server saves it and restarts, signing in nowhere; the same one signs in', async () => {
    const f = fixture();
    const chosen: Array<string | null> = [];
    f.deps.server = { current: 'https://a.trycloudflare.com', choose: async (origin) => { chosen.push(origin); } };
    const handlers = makeChatHandlers(f.deps);
    await expect(handlers.login({ login: 'alice', password: 'pw', server: 'b.trycloudflare.com' }, ctx)).resolves.toEqual({ ok: false, code: 'unavailable' });
    await expect(handlers.login({ login: 'alice', password: 'pw', server: 'ftp://x' }, ctx)).resolves.toEqual({ ok: false, code: 'bad_request' });
    await expect(handlers.login({ login: 'alice', password: 'pw', server: '' }, ctx)).resolves.toEqual({ ok: false, code: 'unavailable' });
    expect(chosen).toEqual(['https://b.trycloudflare.com', null]);
    expect(f.actions).toEqual([]);
    await expect(handlers.login({ login: 'alice', password: 'pw', server: 'https://a.trycloudflare.com/' }, ctx)).resolves.toEqual({ ok: true });
    expect(handlers.currentStatus().server).toBe('https://a.trycloudflare.com');
  });
  it('answers a refused login with its code and opens nothing', async () => {
    const f = fixture();
    f.deps.auth.login = async () => { throw Object.assign(new Error('auth invalid_credentials'), { code: 'invalid_credentials' }); };
    await expect(f.handlers.login({ login: 'alice', password: 'bad' }, ctx)).resolves.toEqual({ ok: false, code: 'invalid_credentials' });
    expect(f.actions).toEqual([]);
  });
  it('lets a failure that is not the account service\'s through as an error', async () => {
    const f = fixture();
    f.deps.auth.login = async () => { throw new Error('disk full'); };
    await expect(f.handlers.login({ login: 'alice', password: 'pw' }, ctx)).rejects.toThrow('disk full');
  });
  it('sign-out while opening the DB prevents the obsolete identity from starting', async () => {
    const f = fixture();
    let release!: () => void;
    let opening!: () => void;
    const entered = new Promise<void>((resolve) => { opening = resolve; });
    f.deps.db.open = async (target) => {
      if (target) { opening(); await new Promise<void>((resolve) => { release = resolve; }); }
      return { ok: true };
    };
    const signIn = f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    await entered;
    const signOut = f.handlers.logout(undefined, ctx);
    release();
    await Promise.all([signIn, signOut]);
    expect(f.actions).not.toContain('start');
    expect(f.handlers.currentStatus().user).toBeNull();
  });
  it('a sign-in that arrives during the settings write supersedes the one being written', async () => {
    const f = fixture();
    let release!: () => void;
    let writing!: () => void;
    const entered = new Promise<void>((resolve) => { writing = resolve; });
    f.gate.beforeSet = async (value) => {
      if (value?.user !== 'alice') return;
      writing();
      await new Promise<void>((resolve) => { release = resolve; });
    };
    const first = f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    await entered;
    const second = f.handlers.login({ login: 'bob', password: 'pw' }, ctx);
    release();
    await Promise.all([first, second]);
    // Alice's store may open, but she is never started and no renderer is pointed at her database.
    expect(f.actions).toEqual(['key', 'open', 'key', 'open', 'start']);
    expect(f.retargets).toEqual(['bob']);
    expect(f.handlers.currentStatus().user).toBe('bob');
  });
});

describe('directory calls from the page', () => {
  const failWith = (code: string) => Object.assign(new Error(`directory ${code}`), { code });

  it('refuses every call while signed out, without asking the account service', async () => {
    const f = fixture();
    let asked = 0;
    f.deps.directory.search = async () => { asked++; return { users: [], total: 0 }; };
    const handlers = makeChatHandlers(f.deps);
    await expect(handlers.searchUsers({ query: 'bo' }, ctx)).rejects.toMatchObject({ code: 'E_CHAT_NOT_CONFIGURED' });
    await expect(handlers.createConversation({ kind: 'direct', members: ['bob'] }, ctx)).rejects.toMatchObject({ code: 'E_CHAT_NOT_CONFIGURED' });
    await expect(handlers.conversationTitles(undefined, ctx)).rejects.toMatchObject({ code: 'E_CHAT_NOT_CONFIGURED' });
    await expect(handlers.presence({ users: ['bob'] }, ctx)).rejects.toMatchObject({ code: 'E_CHAT_NOT_CONFIGURED' });
    expect(asked).toBe(0);
  });

  it('searches for the page of five and passes the answer through', async () => {
    const f = fixture();
    const asked: unknown[] = [];
    f.deps.directory.search = async (q, limit) => { asked.push([q, limit]); return { users: [{ id: 'bob', displayName: 'Bob' }], total: 38 }; };
    await f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    await expect(f.handlers.searchUsers({ query: 'bo' }, ctx)).resolves.toEqual({ users: [{ id: 'bob', displayName: 'Bob' }], total: 38 });
    expect(asked).toEqual([['bo', 5]]);
  });

  it('creates, and lists the conversations with their titles', async () => {
    const f = fixture();
    f.deps.directory.create = async (req) => ({ convId: 9, kind: req.kind, title: req.title ?? null, created: true });
    f.deps.directory.list = async () => [{ convId: 9, kind: 'group', title: 'Trip', peer: null, memberCount: 3, members: [] }];
    await f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    await expect(f.handlers.createConversation({ kind: 'group', title: 'Trip', members: ['bob', 'cy'] }, ctx)).resolves.toEqual({ convId: 9, kind: 'group', title: 'Trip', created: true });
    await expect(f.handlers.conversationTitles(undefined, ctx)).resolves.toEqual({ items: [{ convId: 9, kind: 'group', title: 'Trip', peer: null, memberCount: 3, members: [] }] });
  });

  it('chat:presence forwards the users to the directory and passes who is online through', async () => {
    const f = fixture();
    const asked: unknown[] = [];
    f.deps.directory.presence = async (users) => { asked.push(users); return ['bob']; };
    await f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    await expect(f.handlers.presence({ users: ['bob', 'cy'] }, ctx)).resolves.toEqual({ online: ['bob'] });
    expect(asked).toEqual([['bob', 'cy']]);
  });

  it('chat:presence maps session_ended like conversationTitles, and any other failure to unavailable', async () => {
    const f = fixture();
    await f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    f.deps.directory.presence = async () => { throw failWith('unavailable'); };
    await expect(f.handlers.presence({ users: ['bob'] }, ctx)).rejects.toMatchObject({ code: 'E_CHAT_UNAVAILABLE', retryable: true });
    f.deps.directory.presence = async () => { throw failWith('session_ended'); };
    await expect(f.handlers.presence({ users: ['bob'] }, ctx)).rejects.toMatchObject({ code: 'E_CHAT_NOT_CONFIGURED' });
    await vi.waitFor(() => expect(f.handlers.currentStatus()).toMatchObject({ state: 'signedOut', user: null }));
  });

  it.each([
    ['unknown_member', 'E_NOT_FOUND', false],
    ['bad_request', 'E_VALIDATION', false],
    ['unavailable', 'E_CHAT_UNAVAILABLE', true],
  ])('maps the account service\'s %s to %s', async (code, mapped, retryable) => {
    const f = fixture();
    f.deps.directory.create = async () => { throw failWith(code); };
    await f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    await expect(f.handlers.createConversation({ kind: 'direct', members: ['bob'] }, ctx)).rejects.toMatchObject({ code: mapped, retryable });
  });

  it('an ended session closes the local one and shows the login', async () => {
    const f = fixture();
    f.deps.directory.list = async () => { throw failWith('session_ended'); };
    await f.handlers.login({ login: 'alice', password: 'pw' }, ctx);
    await expect(f.handlers.conversationTitles(undefined, ctx)).rejects.toMatchObject({ code: 'E_CHAT_NOT_CONFIGURED' });
    await vi.waitFor(() => expect(f.handlers.currentStatus()).toMatchObject({ state: 'signedOut', user: null }));
  });
});
