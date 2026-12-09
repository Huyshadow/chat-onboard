import { describe, expect, it } from 'vitest';
import { createChatEngine } from '../../../src/chat/application/engine/engine';
import { IDLE_DIFFERENCE_MS } from '../../../src/chat/application/engine/engine-helpers';
import { clonePersistenceSnapshot, type PersistenceSnapshot } from '../../../src/chat/application/engine/persistence';
import type { ChatCommand, ChatEngineDeps } from '../../../src/chat/application/engine/chat-engine';
import type { StoredMessage } from '../../../src/shared/domain/chat-domain';

function setup(overrides: Partial<ChatEngineDeps> = {}) {
  const commands: ChatCommand[] = [];
  const messages: StoredMessage[] = [];
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const engine = createChatEngine({
    user: 'bob',
    send: (command) => { commands.push(command); },
    persistState: () => undefined,
    changed: () => undefined,
    phase: () => undefined,
    applyUpdates: async (page) => { messages.push(...page.messages); },
    // A catch-up that never answers: these tests are about the send side, which does not wait for it (D3).
    difference: () => ({ getDifference: () => new Promise(() => undefined), reset: () => undefined }),
    schedule: (run, ms) => {
      if (ms === IDLE_DIFFERENCE_MS) return () => undefined;
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    ...overrides,
  });
  const fire = (ms: number) => {
    const active = timers.findIndex((timer) => timer.ms === ms && !timer.cancelled);
    if (active < 0) throw new Error(`No active ${ms} ms timer`);
    timers.splice(active, 1)[0]!.run();
  };
  const sends = () => commands.flatMap((command) => command.type === 'sendBatch' ? [command.items.map((item) => item.clientMsgId)] : []);
  return { engine, commands, messages, timers, fire, sends };
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('chat application without protocol or storage adapters', () => {
  it('does not expose an attachment hash before its save succeeds', async () => {
    let finish!: (ok: boolean) => void;
    let calls = 0;
    const { engine } = setup({ persistState: () => ++calls === 1 ? true : new Promise<boolean>((resolve) => { finish = resolve; }) });
    await engine.submit({ clientMsgId: 'hash', convId: 1, body: '', ts: 1, attachment: { source: 'token', name: 'a', size: 1, mime: 'image/png' } });
    const saving = engine.recordAttachmentHash('hash', 'a'.repeat(64));
    expect(engine.outbox.get('hash')?.attachment?.sha256).toBeUndefined();
    finish(false);
    expect(await saving).toBe(false);
    expect(engine.outbox.get('hash')?.attachment?.sha256).toBeUndefined();
  });
  it('does not confirm a different hash while the first hash save is pending', async () => {
    let finish!: (ok: boolean) => void;
    let calls = 0;
    const { engine } = setup({ persistState: () => ++calls === 1 ? true : new Promise<boolean>((resolve) => { finish = resolve; }) });
    await engine.submit({ clientMsgId: 'hash', convId: 1, body: '', ts: 1, attachment: { source: 'token', name: 'a', size: 1, mime: 'image/png' } });
    const first = engine.recordAttachmentHash('hash', 'a'.repeat(64));
    expect(await engine.recordAttachmentHash('hash', 'b'.repeat(64))).toBe(false);
    finish(true);
    expect(await first).toBe(true);
    expect(engine.outbox.get('hash')?.attachment?.sha256).toBe('a'.repeat(64));
  });
  it('detaches nested collections and entries in a persistence snapshot', () => {
    const source: PersistenceSnapshot = {
      convs: new Map([[1, { cursor: 2, lastSeq: 2, readSeq: 1 }]]),
      outbox: new Map([['a', { clientMsgId: 'a', convId: 1, body: 'hello', ts: 1, state: 'pending' }]]),
      ids: { last: 1, recent: new Map([['request', 'a']]) },
    };
    const detached = clonePersistenceSnapshot(source);
    source.convs.get(1)!.cursor = 5;
    source.outbox.get('a')!.body = 'changed';
    source.ids.recent.set('other', 'a');
    expect(detached.convs.get(1)?.cursor).toBe(2);
    expect(detached.outbox.get('a')?.body).toBe('hello');
    expect(detached.ids.recent.has('other')).toBe(false);
  });
  it('copies the supplied initial state so later owner mutation cannot rewrite engine state', () => {
    const { engine } = setup();
    const supplied = new Map([[9, { cursor: 3, lastSeq: 4, readSeq: 1 }]]);
    const outbox = new Map([['x', { clientMsgId: 'x', convId: 9, body: 'hello', ts: 1, state: 'pending' as const }]]);
    const isolated = createChatEngine({
      user: 'bob', send: () => undefined, persistState: () => undefined, changed: () => undefined, phase: () => undefined,
      applyUpdates: async () => undefined, difference: () => null,
    }, { convs: supplied, outbox });
    supplied.get(9)!.cursor = 99;
    outbox.get('x')!.body = 'mutated';
    expect(isolated.convs.get(9)).toEqual({ cursor: 3, lastSeq: 4, readSeq: 1 });
    expect(isolated.outbox.get('x')?.body).toBe('hello');
    const readConvs = isolated.convs;
    const readOutbox = isolated.outbox;
    readConvs.get(9)!.cursor = 123;
    readOutbox.get('x')!.body = 'changed from read model';
    expect(isolated.convs.get(9)?.cursor).toBe(3);
    expect(isolated.outbox.get('x')?.body).toBe('hello');
    expect(engine.convs.size).toBe(0);
  });
  it('sends a new message beside its outbox save (proposal, send flow)', async () => {
    let finishSave!: () => void;
    const saved = new Promise<void>((resolve) => { finishSave = resolve; });
    const t = setup({ persistState: () => saved });
    t.engine.onConnected();
    const queued = t.engine.submit({ convId: 1, clientMsgId: '10', body: 'hello', ts: 10 });
    expect(t.engine.outbox.get('10')?.state).toBe('pending');
    t.fire(0);
    expect(t.commands).toEqual([{
      type: 'sendBatch', convId: 1, items: [{ status: 'pending', convId: 1, clientMsgId: '10', body: 'hello', ts: 10, attempts: 0 }],
    }]);
    finishSave();
    expect(await queued).toBe(true);
    t.engine.handle({ type: 'ackBatch', convId: 1, items: [ok('10', 1)] });
    await flush();
    expect(t.engine.outbox.size).toBe(0);
    expect(t.messages).toEqual([{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'bob', body: 'hello', ts: 20, clientMsgId: '10' }]);
  });

  it('a failed outbox save keeps the message in memory and reconnect sends it with the same id', async () => {
    const t = setup({ persistState: async () => ({ ok: false }) });
    t.engine.onConnected();
    expect(await t.engine.submit({ convId: 1, clientMsgId: 'same-id', body: 'hello', ts: 10 })).toBe(true);
    expect(t.engine.notSaved('same-id')).toBe(true);
    t.fire(0);
    t.engine.onDisconnected();
    t.engine.onConnected();
    expect(t.sends()).toEqual([['same-id'], ['same-id']]);
  });

  it('allows text to pass an uploading attachment and preserves its metadata on acceptance', async () => {
    const t = setup();
    t.engine.onConnected();
    await t.engine.submit({ convId: 1, clientMsgId: '10', body: 'photo', ts: 10, attachment: { source: 'photo-source', name: 'photo.png', size: 12, mime: 'image/png', sha256: 'a'.repeat(64) } });
    await t.engine.submit({ convId: 1, clientMsgId: '11', body: 'next', ts: 11 });
    t.fire(0);
    expect(t.sends()).toEqual([['11']]);
    expect(await t.engine.uploaded('10', 'media-1')).toBe(true);
    expect(t.sends()).toEqual([['11']]);
    t.engine.handle({ type: 'ackBatch', convId: 1, items: [ok('11', 1)] });
    expect(t.sends()).toEqual([['11'], ['10']]);
    t.engine.handle({ type: 'ackBatch', convId: 1, items: [ok('10', 2)] });
    await flush();
    expect(t.messages[1]?.attachment).toEqual({ mediaId: 'media-1', name: 'photo.png', size: 12, mime: 'image/png', sha256: 'a'.repeat(64) });
  });

  it('cancels retries on disconnect and resends the same batch on connect', async () => {
    const t = setup();
    t.engine.onConnected();
    await t.engine.submit({ convId: 1, clientMsgId: '10', body: 'hello', ts: 10 });
    t.fire(0);
    t.engine.handle({ type: 'ackBatch', convId: 1, status: 'retry', items: [] });
    const timer = t.timers.find((item) => item.ms === 1_000)!;
    t.engine.onDisconnected();
    expect(timer.cancelled).toBe(true);
    t.engine.onConnected();
    expect(t.sends()).toEqual([['10'], ['10']]);
    timer.run();
    expect(t.sends()).toEqual([['10'], ['10']]);
  });

  it('copies attachment input when accepting an outbox entry', async () => {
    const { engine } = setup();
    const attachment = { source: 'photo-source', name: 'photo.jpg', size: 4, mime: 'image/jpeg', sha256: undefined as string | undefined };
    const input = { clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment };
    await engine.submit(input);
    attachment.source = 'changed-source';
    expect(engine.outbox.get('p')?.attachment?.source).toBe('photo-source');
  });

  it('schedules one resend for repeated retry verdicts on the same attempt', async () => {
    const t = setup();
    t.engine.onConnected();
    await t.engine.submit({ convId: 1, clientMsgId: '10', body: 'hello', ts: 10 });
    t.fire(0);
    t.engine.handle({ type: 'ackBatch', convId: 1, status: 'retry', items: [] });
    t.engine.handle({ type: 'ackBatch', convId: 1, status: 'retry', items: [] });
    t.fire(1_000);
    expect(t.sends()).toEqual([['10'], ['10']]);
    expect(t.engine.outbox.get('10')?.attempts).toBe(1);
  });
});

function ok(clientMsgId: string, serverId: number) {
  return { status: 'ok' as const, clientMsgId, serverId, serverMsgId: `s${serverId}`, ts: 20, pts: serverId, ptsCount: 1 };
}
