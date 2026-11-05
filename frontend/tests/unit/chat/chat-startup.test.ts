import { describe, expect, it } from 'vitest';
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
  } as unknown as ChatHandlerDeps;
  return { deps, actions, retargets, gate, handlers: makeChatHandlers(deps) };
}
describe('direct SQLite chat startup', () => {
  it('opens the key and empty database before starting chat', async () => {
    const f = fixture();
    await f.handlers.configure({ user: 'alice', server: 'localhost:7001' }, ctx);
    expect(f.actions).toEqual(['key', 'open', 'start']);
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
    const signIn = f.handlers.configure({ user: 'alice', server: 'localhost:7001' }, ctx);
    await entered;
    const signOut = f.handlers.configure(null, ctx);
    release();
    await Promise.all([signIn, signOut]);
    expect(f.actions).not.toContain('start');
    expect(f.handlers.currentStatus().user).toBeNull();
  });
  it('a configure that arrives during the settings write supersedes the one being written', async () => {
    const f = fixture();
    let release!: () => void;
    let writing!: () => void;
    const entered = new Promise<void>((resolve) => { writing = resolve; });
    f.gate.beforeSet = async (value) => {
      if (value?.user !== 'alice') return;
      writing();
      await new Promise<void>((resolve) => { release = resolve; });
    };
    const first = f.handlers.configure({ user: 'alice', server: 'localhost:7001' }, ctx);
    await entered;
    const second = f.handlers.configure({ user: 'bob', server: 'localhost:7001' }, ctx);
    release();
    await Promise.all([first, second]);
    // Alice's store may open, but she is never started and no renderer is pointed at her database.
    expect(f.actions).toEqual(['key', 'open', 'key', 'open', 'start']);
    expect(f.retargets).toEqual(['bob']);
    expect(f.handlers.currentStatus().user).toBe('bob');
  });
});
