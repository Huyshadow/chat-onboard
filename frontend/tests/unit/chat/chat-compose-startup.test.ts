import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../../src/platform/logger';
import { chatLogin, chatLogout, chatOpenPort } from '../../../src/shared/ipc/channels/chat';
import { EVENTS } from '../../../src/shared/ipc/channel-names';
import type { ChatSettings } from '../../../src/shared/ipc/channels/settings';

const state = vi.hoisted(() => ({
  target: null as { file: string; user: string } | null,
  links: [] as ((up: boolean) => void)[],
  received: [] as { event: string; payload: unknown }[],
  getToken: null as (() => Promise<string>) | null,
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/compose-startup', on: () => undefined },
  powerMonitor: { on() {} }, protocol: {}, safeStorage: {},
  webContents: { fromId: () => ({ isDestroyed: () => false, postMessage: (event: string, payload: unknown) => state.received.push({ event, payload }) }) },
  MessageChannelMain: class { port1 = { close() {} }; port2 = { close() {} }; },
}));
vi.mock('../../../src/main/adapters/db/db-host', () => ({ createDbHost: () => ({
  open: async (target: { file: string; user: string } | null) => {
    state.target = target;
    // The real DB host publishes its link before resolving open().
    for (const listener of state.links) listener(target !== null);
    return { ok: true };
  },
  openTarget: () => state.target, state: () => state.target ? 'open' : 'off',
  onLink: (listener: (up: boolean) => void) => { state.links.push(listener); return () => {}; },
  onState: () => () => {}, attachPort: () => true,
  clearDrafts: async () => ({ cleared: true }), dispose: async () => {},
}) }));
vi.mock('../../../src/main/adapters/chat/chat-host', () => ({ createChatHost: (opts: { getToken(): Promise<string> }) => ({
  getToken: (state.getToken = opts.getToken),
  configure: async () => {}, status: () => ({ state: 'off', node: null, pending: 0, mediaBase: null }),
  onLink: () => () => {}, onChanged() {}, onNeedDal() {}, onStatus() {}, onUploadProgress() {}, onReactEvent() {},
  onReactLibraryChanged() {}, dispose: async () => {},
}) }));
vi.mock('../../../src/main/adapters/db/key-store', () => ({ createKeyStore: () => ({ load: async () => ({ status: 'ok', key: Buffer.alloc(32) }) }) }));
vi.mock('../../../src/main/adapters/chat/chat-media', () => ({ createChatMedia: () => ({ resolve: async () => null, signedOut: async () => {} }) }));
vi.mock('../../../src/main/adapters/media/media-protocol', () => ({ registerMediaProtocol() {} }));

import { composeChat, type ChatDeps } from '../../../src/main/compose/chat';

describe('composed chat DAL publication', () => {
  it.each(['bob', null])('never publishes a superseded DB on automatic link-up before sign-in as %s', async (nextUser) => {
    state.target = null; state.links = []; state.received = [];
    let saved: ChatSettings | null = null;
    let release!: () => void;
    let writing!: () => void;
    const entered = new Promise<void>((resolve) => { writing = resolve; });
    const log = createLogger([]);
    const chat = composeChat({
      log, buildDir: '/tmp/build', broadcast() {}, windows: { trusted: new Set([7]) }, dialogs: {},
      servers: [{ host: '127.0.0.1', port: 7001 }], authUrl: 'http://127.0.0.1:8100',
      auth: { restore: async () => null, login: async (login: string) => ({ user: { id: login, displayName: login } }), logout: async () => ({ notice: null }), getToken: async () => 'token' },
      settings: {
        view: () => ({ settings: { chat: saved } }),
        setChat: async (value: ChatSettings | null) => {
          if (value?.user === 'alice') { writing(); await new Promise<void>((resolve) => { release = resolve; }); }
          saved = value;
        },
      },
    } as unknown as ChatDeps);
    const ctx = { correlationId: '99999999-0000-4000-8000-000000000001', senderId: 7, signal: new AbortController().signal, log };
    await chat.handlers[chatOpenPort.name](undefined, ctx);
    const first = chat.handlers[chatLogin.name]({ login: 'alice', password: 'pw' }, ctx);
    await entered;
    const second = (nextUser ? chat.handlers[chatLogin.name]({ login: nextUser, password: 'pw' }, ctx) : chat.handlers[chatLogout.name](undefined, ctx));
    release();
    await Promise.all([first, second]);
    const sessions = () => state.received.filter((m) => m.event === EVENTS.dalPort && m.payload !== null)
      .map((m) => (m.payload as { session: string }).session.split('@')[0]);
    expect(sessions()).toEqual(nextUser ? ['bob'] : []);
    // An ordinary crash/reopen must still reattach the accepted identity.
    for (const listener of state.links) listener(false);
    for (const listener of state.links) listener(true);
    expect(sessions()).toEqual(nextUser ? ['bob', 'bob'] : []);
    await chat.dispose();
  });

  it('an account session the server ended closes the local one and shows login', async () => {
    state.target = null; state.links = []; state.received = [];
    let saved: ChatSettings | null = null;
    const log = createLogger([]);
    let ended = false;
    const chat = composeChat({
      log, buildDir: '/tmp/build', broadcast() {}, windows: { trusted: new Set([7]) }, dialogs: {},
      servers: [{ host: '127.0.0.1', port: 7001 }], authUrl: 'http://127.0.0.1:8100',
      auth: {
        restore: async () => null, login: async (login: string) => ({ user: { id: login, displayName: login } }), logout: async () => ({ notice: null }),
        getToken: async () => { if (ended) throw Object.assign(new Error('auth session_ended'), { code: 'session_ended' }); return 'token'; },
      },
      settings: { view: () => ({ settings: { chat: saved } }), setChat: async (value: ChatSettings | null) => { saved = value; } },
    } as unknown as ChatDeps);
    const ctx = { correlationId: '99999999-0000-4000-8000-000000000001', senderId: 7, signal: new AbortController().signal, log };
    await chat.handlers[chatLogin.name]({ login: 'alice', password: 'pw' }, ctx);
    expect(await state.getToken!()).toBe('token');
    ended = true;
    await expect(state.getToken!()).rejects.toMatchObject({ code: 'session_ended' });
    await vi.waitFor(() => expect(saved).toBeNull());
    await expect(chat.handlers['chat:status'](undefined, ctx)).resolves.toMatchObject({ state: 'signedOut', user: null });
    await chat.dispose();
  });
});
