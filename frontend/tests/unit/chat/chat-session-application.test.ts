import { describe, expect, it } from 'vitest';
import { createChatSession, SessionFailure, SessionOpenUnavailable } from '../../../src/chat/application/session/session';
import type { SessionResources } from '../../../src/chat/application/session/session-ports';
import { createChatEngine } from '../../../src/chat/application/engine/engine';
import { STORAGE_FULL } from '../../../src/chat/application/engine/persistence';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

const identity = { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }] };
// v1/2: the Page mints the id; the session hands it to the engine as it is.
const send = { op: 'send', convId: 1, body: 'hello', clientMsgId: '100', ts: 100 } as const;
const attach = { op: 'attach', convId: 1, body: '', clientMsgId: '100', ts: 100, file: { source: 'selected', name: 'a.png', size: 1, mime: 'image/png' } } as const;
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
  let saving: Promise<boolean> | (() => Promise<unknown>) = Promise.resolve(true);
  let media = true;
  let readable = true;
  const app = createChatSession({
    schedule: (fn, ms) => { callbacks.push(fn); return scheduler.schedule(fn, ms); },
    open: async (_identity, isCurrent) => {
      events.push('open');
      await opening;
      if (failOpen) throw new SessionOpenUnavailable(new Error('locked'));
      const engine = createChatEngine({
        user: 'bob', send: () => undefined, persistState: () => (typeof saving === 'function' ? saving() : saving) as Promise<boolean>,
        applyUpdates: async () => undefined, difference: () => null,
        changed: () => undefined, phase: () => undefined,
      });
      const resource: SessionResources = {
        engine, markReactionPlayed: async () => undefined,
        connected: () => true, mediaAvailable: () => media,
        inspectAttachment: async (file) => readable ? file : null,
        kickAttachments: () => events.push('upload'), resetAttachment: () => undefined,
        start: () => events.push('start'), halt: () => events.push('halt'),
        reconnect: () => events.push('reconnect'),
        front: () => events.push('front'),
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
    saving: (p: Promise<boolean> | (() => Promise<unknown>)) => { saving = p; },
    media: (value: boolean) => { media = value; }, readable: (value: boolean) => { readable = value; },
    begin: async () => { await app.storeChanged(true); await app.start(identity); },
  };
}

describe('worker session application', () => {
  it('reactPull settles when the receiver\'s priority pull is done, and at once when the session has no receiver', async () => {
    const t = rig();
    await t.begin();
    expect(await t.app.execute({ op: 'reactPull' })).toEqual({ pulled: true });
    const pull = gate<void>();
    t.resources[0]!.reactPull = () => pull.promise;
    let done = false;
    const request = t.app.execute({ op: 'reactPull' }).then((r) => { done = true; return r; });
    await settle();
    expect(done).toBe(false);
    pull.resolve();
    expect(await request).toEqual({ pulled: true });
  });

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
    await expect(t.app.execute({ ...attach, clientMsgId: '101', ts: 101 })).rejects.toMatchObject({ reason: 'mediaUnavailable' });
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

  it('a text message whose outbox save fails is still admitted and kept in memory (proposal case 1)', async () => {
    const t = rig();
    await t.begin();
    t.saving(Promise.resolve(false));
    await expect(t.app.execute(send)).resolves.toBeDefined();
    expect(t.resources[0]!.engine.outbox.size).toBe(1);
  });

  it('engine never rewrites the id', async () => {
    const t = rig();
    await t.begin();
    expect(await t.app.execute({ ...send, clientMsgId: '1762230000123', ts: 1762230000123 })).toEqual({ clientMsgId: '1762230000123' });
    expect([...t.resources[0]!.engine.outbox.values()]).toEqual([expect.objectContaining({ clientMsgId: '1762230000123', ts: 1762230000123, body: 'hello' })]);
  });

  it('a retry of the hand-over with the same id answers the row it has; other content under that id is refused', async () => {
    const t = rig();
    await t.begin();
    const saved = gate<boolean>();
    t.saving(saved.promise);
    const first = t.app.execute(send);
    const again = t.app.execute(send);
    saved.resolve(true);
    expect(await first).toEqual({ clientMsgId: '100' });
    expect(await again).toEqual({ clientMsgId: '100' });
    expect(t.resources[0]!.engine.outbox.size).toBe(1);
    await expect(t.app.execute({ ...send, body: 'something else' })).rejects.toMatchObject({ reason: 'unavailable' });
    expect(t.resources[0]!.engine.outbox.get('100')?.body).toBe('hello');
  });

  it('a quota refusal of a text message keeps it, sending and not saved (it went out beside its save)', async () => {
    const t = rig();
    await t.begin();
    t.saving(() => Promise.resolve(STORAGE_FULL));
    expect(await t.app.execute(send)).toEqual({ clientMsgId: '100' });
    expect(t.resources[0]!.engine.outbox.has('100')).toBe(true);
    expect(t.resources[0]!.engine.notSaved('100')).toBe(true);
  });

  it('a quota refusal of a file queues nothing, so a retry with the same id queues it', async () => {
    const t = rig();
    await t.begin();
    let refuse = true;
    t.saving(() => { if (refuse) { refuse = false; return Promise.resolve(STORAGE_FULL); } return Promise.resolve(true); });
    await expect(t.app.execute(attach)).rejects.toMatchObject({ reason: 'notSaved' });
    expect(t.resources[0]!.engine.outbox.size).toBe(0);
    expect(await t.app.execute(attach)).toEqual({ clientMsgId: '100' });
    expect([...t.resources[0]!.engine.outbox.keys()]).toEqual(['100']);
  });
});
