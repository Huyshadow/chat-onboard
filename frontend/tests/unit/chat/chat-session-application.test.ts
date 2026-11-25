import { describe, expect, it } from 'vitest';
import { createChatSession, SessionFailure, SessionOpenUnavailable } from '../../../src/chat/application/session';
import type { SessionResources } from '../../../src/chat/application/session-ports';
import { createChatEngine } from '../../../src/chat/application/engine';
import { createMessageSubmission } from '../../../src/chat/application/message-submission';
import { createClientIdClock } from '../../../src/chat/application/client-id';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

const identity = { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }] };
// An id this session did not mint is sent under a new one from the clock (100 here), as after a chat process restart.
const send = { op: 'send', convId: 1, body: 'hello', clientMsgId: '1' } as const;
const attach = { op: 'attach', convId: 1, body: '', requestKey: 'photo', file: { source: 'selected', name: 'a.png', size: 1, mime: 'image/png' } } as const;
const settle = async () => { for (let n = 0; n < 30; n++) await Promise.resolve(); };
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function rig() {
  const events: string[] = [];
  const scheduler = createFakeScheduler();
  const callbacks: (() => void)[] = [];
  const resources: SessionResources[] = [];
  const engines: ReturnType<typeof createChatEngine>[] = [];
  const generations: (() => boolean)[] = [];
  let failOpen = false;
  let opening = Promise.resolve();
  let flushing: Promise<boolean> = Promise.resolve(true);
  let saving: Promise<boolean> = Promise.resolve(true);
  let media = true;
  let readable = true;
  const app = createChatSession({
    schedule: (fn, ms) => { callbacks.push(fn); return scheduler.schedule(fn, ms); },
    open: async (_identity, isCurrent) => {
      events.push('open');
      await opening;
      if (failOpen) throw new SessionOpenUnavailable(new Error('locked'));
      const ids = { last: 0, recent: new Map<string, string>() };
      const engine = createChatEngine({
        user: 'bob', historyPageSize: 100, send: () => undefined,
        persistMessage: () => undefined, persistState: () => saving,
        changed: () => undefined, phase: () => undefined,
      });
      const resource: SessionResources = {
        engine, submission: createMessageSubmission({ ids, clock: createClientIdClock({ now: () => 100, last: 0 }), recentLimit: 1000, queue: (entry) => engine.queueSend(entry) }),
        knownRequest: (key) => ids.recent.get(key),
        connected: () => true, mediaAvailable: () => media,
        inspectAttachment: async (file) => readable ? file : null,
        kickAttachments: () => events.push('upload'), resetAttachment: () => undefined,
        start: () => events.push('start'), halt: () => events.push('halt'),
        reconnect: () => events.push('reconnect'),
        flush: async () => { events.push('flush'); const result = await flushing; events.push('drained'); return result; },
        dispose: () => events.push('dispose'),
      };
      resources.push(resource);
      engines.push(engine);
      generations.push(isCurrent);
      return resource;
    },
    state: (state) => events.push(state),
    failed: (event) => events.push(event),
  });
  return { app, events, scheduler, callbacks, resources, engines, generations,
    failOpen: () => { failOpen = true; },
    opening: (p: Promise<void>) => { opening = p; },
    flushing: (p: Promise<boolean>) => { flushing = p; },
    saving: (p: Promise<boolean>) => { saving = p; },
    media: (value: boolean) => { media = value; }, readable: (value: boolean) => { readable = value; },
    begin: async () => { await app.storeChanged(true); await app.start(identity); },
  };
}

describe('worker session application', () => {
  it('cancels an attachment queued during startup when stop is requested before opening finishes', async () => {
    const t = rig();
    const opening = gate<void>();
    t.opening(opening.promise);
    await t.app.storeChanged(true);
    const start = t.app.start(identity);
    const request = t.app.execute(attach).catch((error: unknown) => error);
    await settle();
    const stopping = t.app.stop();
    opening.resolve();
    await start;
    await settle();
    expect(t.events).not.toContain('start');
    expect(await request).toMatchObject({ reason: 'unavailable' });
    await stopping;
    expect(t.events).toContain('dispose');
  });

  it.each(['stop', 'replace', 'storeChanged'] as const)('retires without waiting for attachment inspection (%s)', async (action) => {
    const t = rig();
    await t.begin();
    const inspection = gate<typeof attach.file>();
    t.resources[0]!.inspectAttachment = () => inspection.promise;
    const request = t.app.execute(attach).catch((error: unknown) => error);
    await settle();
    const retiring = action === 'stop' ? t.app.stop()
      : action === 'replace' ? t.app.start({ ...identity, user: 'alice' }) : t.app.storeChanged(false);
    expect(t.generations[0]!()).toBe(false);
    await settle();
    expect(t.events).toContain('dispose');
    expect(await request).toMatchObject({ reason: 'unavailable' });
    await retiring;
    inspection.resolve(attach.file);
    await settle();
    expect(t.engines[0]!.outbox.size).toBe(0);
    expect(t.events).not.toContain('upload');
  });

  it('serializes opening, commands and stop, and drains writes before stop resolves', async () => {
    const t = rig();
    const opening = gate<void>();
    const flush = gate<boolean>();
    t.opening(opening.promise);
    t.flushing(flush.promise);
    await t.app.storeChanged(true);
    const start = t.app.start(identity);
    const submission = t.app.execute(send);
    await settle();
    expect(t.events).toEqual(['open']);
    opening.resolve();
    await start;
    expect(await submission).toEqual({ clientMsgId: '100' });
    let stopped = false;
    const stop = t.app.stop().then(() => { stopped = true; });
    await settle();
    expect(stopped).toBe(false);
    expect(t.events).toEqual(['open', 'start', 'halt', 'flush']);
    flush.resolve(true);
    await stop;
    expect(t.events.slice(-2)).toEqual(['drained', 'dispose']);
    await expect(t.app.execute(send)).rejects.toMatchObject({ reason: 'notConfigured' });
  });

  it('rejects queued commands immediately after DAL loss and invalidates old publications', async () => {
    const t = rig();
    await t.begin();
    const command = t.app.execute(send);
    const loss = t.app.storeChanged(false);
    expect(t.generations[0]!()).toBe(false);
    await expect(command).rejects.toMatchObject({ reason: 'unavailable' });
    await loss;
    expect([...t.resources[0]!.engine.outbox]).toEqual([]);
    await expect(t.app.execute(send)).rejects.toBeInstanceOf(SessionFailure);
    expect(t.events.at(-1)).toBe('offline');
  });

  it('exhausts the existing backoff and stops retrying after the fifth retry', async () => {
    const t = rig();
    t.failOpen();
    await t.begin();
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      t.scheduler.advance(delay - 1);
      await settle();
      expect(t.events.at(-1)).toBe('offline');
      t.scheduler.advance(1);
      await settle();
    }
    expect(t.events.filter((event) => event === 'open')).toHaveLength(6);
    expect(t.events.at(-1)).toBe('unavailable');
    expect(t.scheduler.pending()).toBe(0);
  });

  it('cancels pending retries on stop', async () => {
    const t = rig();
    t.failOpen();
    await t.begin();
    await t.app.stop();
    t.scheduler.advance(60000);
    await settle();
    expect(t.events.filter((event) => event === 'open')).toHaveLength(1);
  });

  it('ignores a cancelled retry callback after a new start of the same identity', async () => {
    const t = rig();
    t.failOpen();
    await t.begin();
    const staleRetry = t.callbacks[0]!;
    await t.app.stop();
    const opening = gate<void>();
    t.opening(opening.promise);
    const restart = t.app.start(identity);
    await settle();
    staleRetry();
    opening.resolve();
    await restart;
    await settle();
    expect(t.events.filter((event) => event === 'open')).toHaveLength(2);
  });

  it('skips timed-out requests queued behind startup', async () => {
    const t = rig();
    const opening = gate<void>();
    t.opening(opening.promise);
    await t.app.storeChanged(true);
    const start = t.app.start(identity);
    const controller = new AbortController();
    const request = t.app.execute(send, controller.signal);
    controller.abort(new Error('expired'));
    opening.resolve();
    await start;
    await expect(request).rejects.toThrow('expired');
    expect(t.resources[0]!.engine.outbox.size).toBe(0);
  });

  it('opens once when start arrives just before the first store', async () => {
    const t = rig();
    const start = t.app.start(identity);
    const store = t.app.storeChanged(true);
    await start;
    await store;
    expect(t.events).toEqual(['open', 'start']);
  });

  it('disposes an opening generation replaced before it can start', async () => {
    const t = rig();
    const opening = gate<void>();
    t.opening(opening.promise);
    await t.app.storeChanged(true);
    const start = t.app.start(identity);
    await settle();
    const replaced = t.app.storeChanged(true);
    opening.resolve();
    await start;
    await replaced;
    expect(t.generations.map((current) => current())).toEqual([false, true]);
    expect(t.events.filter((event) => event === 'start')).toHaveLength(1);
    expect(t.events).toContain('dispose');
  });

  it('reports failed shutdown writes and still completes cleanup', async () => {
    const t = rig();
    await t.begin();
    t.flushing(Promise.resolve(false));
    await t.app.stop();
    expect(t.events.slice(-3)).toEqual(['drained', 'flushFailed', 'dispose']);
  });

  it('preserves an attachment request identity and refuses new media on a server without it', async () => {
    const t = rig();
    await t.begin();
    expect(await t.app.execute(attach)).toEqual({ clientMsgId: '100' });
    t.media(false);
    t.readable(false);
    expect(await t.app.execute(attach)).toEqual({ clientMsgId: '100' });
    await expect(t.app.execute({ ...attach, requestKey: 'new' })).rejects.toMatchObject({ reason: 'mediaUnavailable' });
    void t.engines[0]!.uploadFailed('100');
    expect(await t.app.execute({ op: 'retry', clientMsgId: '100' })).toEqual({ retried: false });
    expect(await t.app.execute({ op: 'discard', clientMsgId: '100' })).toEqual({ discarded: true });
    expect(await t.app.execute({ op: 'markRead', convId: 1 })).toEqual({ readSeq: 0 });
  });

  it('refuses unreadable files and an attachment whose admission was not saved', async () => {
    const t = rig();
    await t.begin();
    t.readable(false);
    await expect(t.app.execute(attach)).rejects.toMatchObject({ reason: 'attachmentUnreadable' });
    expect(t.resources[0]!.engine.outbox.size).toBe(0);
    t.readable(true);
    t.saving(Promise.resolve(false));
    await expect(t.app.execute(attach)).rejects.toMatchObject({ reason: 'unavailable' });
  });

  it('mints a text send\'s id at once, without waiting behind a command still saving', async () => {
    const t = rig();
    await t.begin();
    const saved = gate<boolean>();
    t.saving(saved.promise);
    const first = t.app.execute(send);
    await settle();
    await expect(t.app.execute({ op: 'newId' })).resolves.toEqual({ clientMsgId: '101' });
    saved.resolve(true);
    await expect(first).resolves.toEqual({ clientMsgId: '100' });
    await expect(t.app.execute({ op: 'send', convId: 1, body: 'next', clientMsgId: '101' })).resolves.toEqual({ clientMsgId: '101' });
  });

  it('a text message whose outbox save fails is still admitted and kept in memory (proposal case 1)', async () => {
    const t = rig();
    await t.begin();
    t.saving(Promise.resolve(false));
    await expect(t.app.execute(send)).resolves.toBeDefined();
    expect(t.resources[0]!.engine.outbox.size).toBe(1);
  });
});
