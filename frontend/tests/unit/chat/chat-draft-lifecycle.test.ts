import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeChatHandlers, type ChatHandlerDeps } from '../../../src/main/ipc/handlers/chat';
import { createSettingsService } from '../../../src/main/settings/settings-service';
import { createDbHost, type DbLink, type DbTarget } from '../../../src/main/db/db-host';
import { createLogger } from '../../../src/platform/logger';
import type { HostStatus } from '../../../src/main/chat/chat-host';
import type { KeyLoad } from '../../../src/main/db/key-store';
import type { ToDb } from '../../../src/db/control-protocol';
import { createInvokeHandler } from '../../../src/platform/router';
import { chatConfigure } from '../../../src/shared/ipc/channels/chat';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

const log = createLogger([]);
const ctx = { correlationId: '99999999-0000-4000-8000-000000000001', senderId: 1, signal: new AbortController().signal, log };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });
async function handlersFixture() {
  const dir = await fs.mkdtemp(join(tmpdir(), 'chat-lifecycle-')); dirs.push(dir);
  let failSettings = false;
  const settings = await createSettingsService({ dir, log, applyTheme: () => {}, fs: { ...fs, rename: async (from, to) => {
    if (failSettings) throw new Error('disk failure');
    await fs.rename(from, to);
  } } });
  await settings.setChat({ user: 'alice', server: 'localhost:7001', device: 'device-a', migrateFullyDone: true });
  let status: HostStatus = { state: 'online', node: 'node-a', pending: 0, mediaBase: null };
  let key: KeyLoad = { status: 'ok', key: randomBytes(32) };
  let dbState: 'open' | 'off' | 'unavailable' = 'open';
  let cleared = true;
  let openCode: 'E_DB_NEWER' | 'E_DB_OPEN_FAILED' | undefined;
  const actions: string[] = [];
  const targets: (DbTarget | null)[] = [];
  const deps: ChatHandlerDeps = {
    settings, userDataDir: dir, log,
    host: { configure: async (next) => { actions.push(next ? 'start' : 'stop'); status = { ...status, state: next ? 'online' : 'off' }; },
      status: () => status, request: async () => ({ ok: false, code: 'E_CHAT_UNAVAILABLE' }) },
    db: {
      open: async (target) => { targets.push(target); actions.push(target ? 'open' : 'close'); dbState = target ? (openCode ? 'unavailable' : 'open') : 'off'; return openCode && target ? { ok: false, code: openCode } : { ok: true }; },
      clearDrafts: async () => {
        const disk = JSON.parse(await fs.readFile(join(dir, 'settings.json'), 'utf8'));
        expect(disk.legacyDraftSuppressed).toContain('alice@localhost:7001');
        actions.push('clear'); return { cleared };
      },
      state: () => dbState, onState: () => () => {}, hasData: () => true,
    },
    keys: { load: async () => key, reset: async () => '' },
    migration: { arm: () => {}, stop: async () => {}, progress: () => null, onProgress: () => () => {}, run: async () => ({ ok: true, convs: 0, messages: 0 }) },
    ports: { openWindowLink: () => false, retargetDal: () => {} },
    hasLegacy: async () => false, archiveLegacy: async () => {},
    files: { pickFile: async () => null, pickSavePath: async () => null, stat: async () => ({ isFile: () => true, size: 1 }), copy: async () => {} },
    media: { resolve: async () => null }, newDevice: () => 'device-new',
  };
  return { handlers: makeChatHandlers(deps), deps, settings, actions, targets,
    failSettings: () => { failSettings = true; }, cleanup: (value: boolean) => { cleared = value; },
    blocked: (value: 'lost' | 'unavailable' | 'E_DB_NEWER' | 'E_DB_OPEN_FAILED') => {
      if (value === 'lost' || value === 'unavailable') key = { status: value };
      else openCode = value;
    } };
}

describe('draft cleanup during chat configuration', () => {
  it('persists suppression before clear and stops the session only after clearing', async () => {
    const f = await handlersFixture();
    const result = await f.handlers.configure(null, ctx);
    expect(f.actions).toEqual(['clear', 'stop', 'close']);
    expect(result).toMatchObject({ state: 'off', user: null });
    expect(result.storageWarning).toBeUndefined();
    expect(f.settings.view().settings.chat).toBeNull();
  });

  it('waits for cleanup and both worker drains before the configure IPC deadline', async () => {
    const f = await handlersFixture();
    await f.settings.suppressLegacyDraftImport('alice@localhost:7001');
    const clock = createFakeScheduler();
    const phases: string[] = [];
    const wait = (phase: string, ms: number) => new Promise<void>((resolve) => { phases.push(phase); clock.schedule(resolve, ms); });
    f.deps.db.clearDrafts = async () => { await wait('clear', 2500); return { cleared: false }; };
    f.deps.host.configure = async () => { await wait('stop', 2000); };
    f.deps.db.open = async () => { await wait('close', 2000); return { ok: true }; };
    const invoke = createInvokeHandler(chatConfigure, f.handlers.configure, { logger: log, isTrustedSender: () => true, validateResponses: true,
      timeoutSignal: (ms) => { const c = new AbortController(); clock.schedule(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms); return c.signal; } });
    const response = invoke(null, { correlationId: ctx.correlationId, payload: null });
    await vi.waitFor(() => expect(phases).toEqual(['clear']));
    clock.advance(2500);
    await vi.waitFor(() => expect(phases).toEqual(['clear', 'stop']));
    clock.advance(2000);
    await vi.waitFor(() => expect(phases).toEqual(['clear', 'stop', 'close']));
    clock.advance(2000);
    expect(await response).toMatchObject({ ok: true, data: { user: null, storageWarning: 'draft_cleanup_incomplete' } });
  });

  it('returns E_NOT_SAVED before touching a usable session if suppression cannot persist', async () => {
    const f = await handlersFixture(); f.failSettings();
    await expect(f.handlers.configure(null, ctx)).rejects.toMatchObject({ code: 'E_NOT_SAVED' });
    expect(f.actions).toEqual([]);
    expect(f.handlers.currentStatus()).toMatchObject({ state: 'online', user: 'alice' });
  });

  it.each(['lost', 'unavailable', 'E_DB_NEWER', 'E_DB_OPEN_FAILED'] as const)('permits sign-out from %s and keeps an incomplete-cleanup warning', async (blocked) => {
    const f = await handlersFixture(); f.blocked(blocked);
    await f.handlers.resume();
    f.actions.length = 0; f.cleanup(false);
    const result = await f.handlers.configure(null, ctx);
    expect(result).toMatchObject({ state: 'off', user: null, storageWarning: 'draft_cleanup_incomplete' });
    expect(f.handlers.currentStatus().storageWarning).toBe('draft_cleanup_incomplete');
    expect(f.settings.view().settings.chat).toBeNull();
  });

  it('derives import eligibility from main settings and clears warnings on successful configuration', async () => {
    const f = await handlersFixture();
    expect(await f.handlers.legacyDraftStatus(undefined, ctx)).toEqual({ identity: 'alice@localhost:7001', allowed: true });
    f.cleanup(false); await f.handlers.configure(null, ctx);
    expect(await f.handlers.legacyDraftStatus(undefined, ctx)).toEqual({ identity: null, allowed: false });
    await f.handlers.configure({ user: 'alice', server: 'localhost:7001' }, ctx);
    expect(f.targets.at(-1)).toMatchObject({ user: 'alice', allowLegacyDraftImport: false });
    expect(await f.handlers.legacyDraftStatus(undefined, ctx)).toEqual({ identity: 'alice@localhost:7001', allowed: false });
    expect(f.handlers.currentStatus().storageWarning).toBeUndefined();
  });
});

function hostFixture() {
  const clock = createFakeScheduler();
  const links: { sent: ToDb[]; message(raw: unknown): void; exit(code: number): void }[] = [];
  const host = createDbHost({ log, schedule: clock.schedule, requestTimeoutMs: 20, restartDelayMs: 10,
    newId: (() => { let i = 0; return () => `request-${++i}`; })(),
    spawn: () => {
      let message = (_raw: unknown) => {}; let exit = (_code: number) => {};
      const sent: ToDb[] = [];
      links.push({ sent, message: (raw) => message(raw), exit: (code) => exit(code) });
      const link: DbLink = { post: (raw) => { sent.push(raw); }, onMessage: (fn) => { message = fn; }, onExit: (fn) => { exit = fn; }, kill: () => {} };
      return link;
    },
  });
  const target = (user: string): DbTarget => ({ user, file: `/tmp/${user}.db`, key: randomBytes(32), allowLegacyDraftImport: true });
  const open = async (user: string) => { const result = host.open(target(user)); links.at(-1)!.message({ type: 'opened', ok: true }); await result; };
  return { host, links, clock, open };
}

describe('DB host clear correlation', () => {
  it('reports cleanup unavailable when the worker is not open', async () => {
    const { host } = hostFixture(); expect(await host.clearDrafts()).toEqual({ cleared: false });
  });
  it('waits for the matching acknowledgement and ignores unknown IDs', async () => {
    const f = hostFixture(); await f.open('alice');
    const result = f.host.clearDrafts();
    const request = f.links[0]!.sent.at(-1)!;
    expect(request.type).toBe('clearDrafts');
    f.links[0]!.message({ type: 'draftsCleared', requestId: 'wrong', cleared: true });
    f.links[0]!.message({ type: 'draftsCleared', requestId: 'request-1', cleared: true });
    expect(await result).toEqual({ cleared: true });
  });
  it.each(['timeout', 'crash', 'retarget'] as const)('settles false on %s and cannot apply a stale acknowledgement to a new target', async (cause) => {
    const f = hostFixture(); await f.open('alice');
    const first = f.host.clearDrafts();
    if (cause === 'timeout') f.clock.advance(20);
    else if (cause === 'crash') f.links[0]!.exit(1);
    else await f.open('bob');
    expect(await first).toEqual({ cleared: false });
    if (cause !== 'retarget') await f.open('bob');
    const next = f.host.clearDrafts();
    f.links[0]!.message({ type: 'draftsCleared', requestId: 'request-1', cleared: true });
    const current = f.links.at(-1)!;
    current.message({ type: 'draftsCleared', requestId: 'request-2', cleared: false });
    expect(await next).toEqual({ cleared: false });
  });
});
