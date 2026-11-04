import { describe, expect, it } from 'vitest';
import { makeChatHandlers, type ChatHandlerDeps } from '../../../src/main/ipc/handlers/chat';
import { createLogger } from '../../../src/platform/logger';
import type { ChatSettings } from '../../../src/shared/ipc/channels/settings';

const log = createLogger([]);
const ctx = { correlationId: '99999999-0000-4000-8000-000000000001', senderId: 1, signal: new AbortController().signal, log };
function fixture() {
  let chat: ChatSettings | null = null;
  const actions: string[] = [];
  const deps = {
    log, userDataDir: '/tmp/startup',
    settings: { view: () => ({ settings: { chat, legacyDraftSuppressed: [] } }), setChat: async (value: ChatSettings | null) => { chat = value; }, suppressLegacyDraftImport: async () => {} },
    keys: { load: async () => { actions.push('key'); return { status: 'ok', key: Buffer.alloc(32) }; }, reset: async () => '' },
    db: { open: async (target: unknown) => { actions.push(target ? 'open' : 'close'); return { ok: true }; }, state: () => 'open', onState: () => () => {}, clearDrafts: async () => ({ cleared: true }) },
    host: { configure: async (target: unknown) => { actions.push(target ? 'start' : 'stop'); }, status: () => ({ state: 'off', node: null, pending: 0, mediaBase: null }), request: async () => ({ ok: false, code: 'E_CHAT_UNAVAILABLE' }) },
    ports: { openWindowLink: () => false, retargetDal: () => {} },
    files: { pickFile: async () => null, pickSavePath: async () => null, stat: async () => ({ isFile: () => true, size: 1 }), copy: async () => {} },
    media: { resolve: async () => null }, newDevice: () => 'device-a',
  } as unknown as ChatHandlerDeps;
  return { deps, actions, handlers: makeChatHandlers(deps) };
}
describe('direct SQLite chat startup', () => {
  it('opens the key and empty database before starting chat without a legacy filesystem dependency', async () => {
    const f = fixture();
    await f.handlers.configure({ user: 'alice', server: 'localhost:7001' }, ctx);
    expect(f.actions).toEqual(['key', 'open', 'start']);
  });
  it('sign-out while opening the DB prevents the obsolete identity from starting', async () => {
    const f = fixture();
    Object.assign(f.deps, { migration: { stop: async () => {}, arm: () => {} }, hasLegacy: async () => false });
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
});
