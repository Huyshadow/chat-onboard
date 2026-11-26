import { describe, expect, it } from 'vitest';
import { createChatEngine } from '../../../src/chat/application/engine';
import { clonePersistenceSnapshot, type PersistenceSnapshot } from '../../../src/chat/application/persistence';
import type { ChatCommand, ChatEngineDeps } from '../../../src/chat/application/chat-engine';
import type { StoredMessage } from '../../../src/shared/domain/chat-domain';

function withoutNumbers(command: ChatCommand): ChatCommand {
  if (command.type !== 'send') return command;
  const { devSeq: _devSeq, inc: _inc, ...rest } = command;
  return rest as ChatCommand;
}

function setup(overrides: Partial<ChatEngineDeps> = {}) {
  const commands: ChatCommand[] = [];
  const messages: StoredMessage[] = [];
  const timers: { run: () => void; cancelled: boolean }[] = [];
  const engine = createChatEngine({
    user: 'bob',
    historyPageSize: 2,
    // Queueing and catch-up are this file's subject; dev_seq/inc numbering is pinned in chat-engine.test.ts.
    send: (command) => { commands.push(withoutNumbers(command)); },
    persistMessage: (message) => { messages.push(message); },
    persistState: () => undefined,
    changed: () => undefined,
    phase: () => undefined,
    schedule: (run) => {
      const timer = { run, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    ...overrides,
  });
  return { engine, commands, messages, timers };
}

const message = (seq: number): StoredMessage => ({ convId: 1, serverId: seq, serverMsgId: `s${seq}`, sender: 'alice', body: `message ${seq}`, ts: seq });

describe('chat application without protocol or storage adapters', () => {
  it('does not expose an attachment hash before its save succeeds', async () => {
    let finish!: (ok: boolean) => void;
    let calls = 0;
    const { engine } = setup({ persistState: () => ++calls === 1 ? true : new Promise<boolean>((resolve) => { finish = resolve; }) });
    await engine.queueSend({ clientMsgId: 'hash', convId: 1, body: '', ts: 1, attachment: { source: 'token', name: 'a', size: 1, mime: 'image/png' } });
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
    await engine.queueSend({ clientMsgId: 'hash', convId: 1, body: '', ts: 1, attachment: { source: 'token', name: 'a', size: 1, mime: 'image/png' } });
    const first = engine.recordAttachmentHash('hash', 'a'.repeat(64));
    expect(await engine.recordAttachmentHash('hash', 'b'.repeat(64))).toBe(false);
    finish(true);
    expect(await first).toBe(true);
    expect(engine.outbox.get('hash')?.attachment?.sha256).toBe('a'.repeat(64));
  });
  it('detaches nested collections and entries in a persistence snapshot', () => {
    const source: PersistenceSnapshot = {
      convs: new Map([[1, { cursor: 2, lastSeq: 2, readSeq: 1, above: new Set([4]) }]]),
      outbox: new Map([['a', { clientMsgId: 'a', convId: 1, body: 'hello', ts: 1, state: 'pending' }]]),
      ids: { last: 1, recent: new Map([['request', 'a']]) },
    };
    const detached = clonePersistenceSnapshot(source);
    source.convs.get(1)!.above.add(5);
    source.outbox.get('a')!.body = 'changed';
    source.ids.recent.set('other', 'a');
    expect(detached.convs.get(1)?.above).toEqual(new Set([4]));
    expect(detached.outbox.get('a')?.body).toBe('hello');
    expect(detached.ids.recent.has('other')).toBe(false);
  });
  it('copies the supplied initial state so later owner mutation cannot rewrite engine state', () => {
    const { engine } = setup();
    const supplied = new Map([[9, { cursor: 3, lastSeq: 4, readSeq: 1, above: new Set([5]) }]]);
    const outbox = new Map([['x', { clientMsgId: 'x', convId: 9, body: 'hello', ts: 1, state: 'pending' as const }]]);
    const isolated = createChatEngine({
      historyPageSize: 200, user: 'bob', send: () => undefined, persistMessage: () => undefined,
      persistState: () => undefined, changed: () => undefined, phase: () => undefined,
    }, { convs: supplied, outbox });
    supplied.get(9)!.cursor = 99;
    supplied.get(9)!.above.add(100);
    outbox.get('x')!.body = 'mutated';
    expect(isolated.convs.get(9)).toEqual({ cursor: 3, lastSeq: 4, readSeq: 1, above: new Set([5]) });
    expect(isolated.outbox.get('x')?.body).toBe('hello');
    const readConvs = isolated.convs;
    const readOutbox = isolated.outbox;
    readConvs.get(9)!.cursor = 123;
    readOutbox.get('x')!.body = 'changed from read model';
    expect(isolated.convs.get(9)?.cursor).toBe(3);
    expect(isolated.outbox.get('x')?.body).toBe('hello');
    expect(engine.convs.size).toBe(0);
  });
  it('sends a new message beside its outbox save, not after it (proposal, send flow)', async () => {
    let finishSave!: () => void;
    const saved = new Promise<void>((resolve) => { finishSave = resolve; });
    const { engine, commands, messages } = setup({ persistState: () => saved });
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    commands.length = 0;
    const queued = engine.queueSend({ convId: 1, clientMsgId: '10', body: 'hello', ts: 10 });
    expect(engine.outbox.get('10')?.state).toBe('pending');
    expect(commands).toEqual([{ type: 'send', convId: 1, clientMsgId: '10', body: 'hello' }]);
    finishSave();
    expect(await queued).toBe(true);
    engine.handle({ type: 'accepted', convId: 1, clientMsgId: '10', serverMsgId: 's1', seq: 1, ts: 20 });
    expect(engine.outbox.size).toBe(0);
    expect(messages).toEqual([{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'bob', body: 'hello', ts: 20, clientMsgId: '10' }]);
  });

  it('a failed outbox save keeps the message in memory: sent once, and sent again after a reconnect (proposal case 1)', async () => {
    const { engine, commands } = setup({ persistState: async () => ({ ok: false }) });
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    expect(await engine.queueSend({ convId: 1, clientMsgId: 'same-id', body: 'hello', ts: 10 })).toBe(true);
    expect(engine.notSaved('same-id')).toBe(true);
    engine.onDisconnected();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    const sends = commands.filter((command) => command.type === 'send');
    expect(sends.map((command) => (command as { clientMsgId: string }).clientMsgId)).toEqual(['same-id', 'same-id']);
  });

  it('uses the supplied history page size and catches up before releasing the outbox', async () => {
    const { engine, commands } = setup();
    await engine.queueSend({ convId: 1, clientMsgId: '10', body: 'after history', ts: 10 });
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [{ convId: 1, lastSeq: 2, readSeq: 0 }] });
    expect(commands).toEqual([{ type: 'inbox' }, { type: 'sync', convId: 1, fromSeq: 0 }]);
    engine.handle({ type: 'history', convId: 1, fromSeq: 0, messages: [message(1), message(2)] });
    expect(commands.at(-1)).toEqual({ type: 'sync', convId: 1, fromSeq: 2 });
    expect(commands.some((command) => command.type === 'send')).toBe(false);
    engine.handle({ type: 'history', convId: 1, fromSeq: 2, messages: [] });
    expect(commands.at(-1)).toEqual({ type: 'send', convId: 1, clientMsgId: '10', body: 'after history' });
  });

  it('keeps gaps until current history proves a hole and ignores duplicate deliveries', () => {
    const skipped: number[][] = [];
    const { engine, messages } = setup({ skipped: (convId, from, to) => { skipped.push([convId, from, to]); } });
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    engine.handle({ type: 'message', message: message(3) });
    engine.handle({ type: 'message', message: message(3) });
    expect(engine.convs.get(1)?.cursor).toBe(0);
    engine.handle({ type: 'history', convId: 1, fromSeq: 1, messages: [message(3)] });
    expect(engine.convs.get(1)?.cursor).toBe(0);
    engine.handle({ type: 'history', convId: 1, fromSeq: 0, messages: [message(3)] });
    expect(engine.convs.get(1)?.cursor).toBe(3);
    expect(messages).toEqual([message(3)]);
    expect(skipped).toEqual([[1, 1, 2]]);
  });

  it('holds an attachment queue until upload and preserves its metadata on acceptance', async () => {
    const { engine, commands, messages } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    commands.length = 0;
    await engine.queueSend({ convId: 1, clientMsgId: '10', body: 'photo', ts: 10, attachment: { source: 'photo-source', name: 'photo.png', size: 12, mime: 'image/png', sha256: 'a'.repeat(64) } });
    await engine.queueSend({ convId: 1, clientMsgId: '11', body: 'next', ts: 11 });
    expect(commands).toEqual([]);
    void engine.uploaded('10', 'media-1');
    // The photo first, then the text held behind it: both in flight at once, in order.
    expect(commands).toEqual([
      { type: 'send', convId: 1, clientMsgId: '10', body: 'photo', attachment: { mediaId: 'media-1', name: 'photo.png' } },
      { type: 'send', convId: 1, clientMsgId: '11', body: 'next' },
    ]);
    engine.handle({ type: 'accepted', convId: 1, clientMsgId: '10', serverMsgId: 's1', seq: 1, ts: 20 });
    expect(messages[0]?.attachment).toEqual({ mediaId: 'media-1', name: 'photo.png', size: 12, mime: 'image/png', sha256: 'a'.repeat(64) });
    expect(commands.at(-1)).toEqual({ type: 'send', convId: 1, clientMsgId: '11', body: 'next' });
  });

  it('cancels retries on disconnect and catches up before resending the same head', async () => {
    const { engine, commands, timers } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    await engine.queueSend({ convId: 1, clientMsgId: '10', body: 'hello', ts: 10 });
    engine.handle({ type: 'sendRejected', retryable: true, clientMsgId: '10' });
    engine.onDisconnected();
    expect(timers[0]?.cancelled).toBe(true);
    commands.length = 0;
    engine.onConnected();
    expect(commands).toEqual([{ type: 'inbox' }]);
    engine.handle({ type: 'inbox', items: [] });
    expect(commands.at(-1)).toEqual({ type: 'send', convId: 1, clientMsgId: '10', body: 'hello' });
  });
});

describe('normalized application rejections', () => {
  it('copies attachment input when accepting an outbox entry', async () => {
    const { engine } = setup();
    const attachment = { source: 'photo-source', name: 'photo.jpg', size: 4, mime: 'image/jpeg', sha256: undefined as string | undefined };
    const input = { clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment };
    await engine.queueSend(input);
    attachment.source = 'changed-source';
    expect(engine.outbox.get('p')?.attachment?.source).toBe('photo-source');
  });
  it('a retry resends the window in order; a final refusal of the head resends what followed it', async () => {
    const { engine, commands, timers } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    await engine.queueSend({ convId: 1, clientMsgId: '10', body: 'first', ts: 10 });
    await engine.queueSend({ convId: 1, clientMsgId: '11', body: 'second', ts: 11 });
    commands.length = 0;
    engine.handle({ type: 'sendRejected', clientMsgId: '10', retryable: true });
    expect(timers).toHaveLength(1);
    expect(commands).toEqual([]);
    timers[0]!.run();
    expect(commands).toEqual([{ type: 'send', convId: 1, clientMsgId: '10', body: 'first' }, { type: 'send', convId: 1, clientMsgId: '11', body: 'second' }]);
    engine.handle({ type: 'sendRejected', clientMsgId: '10', retryable: false });
    expect(engine.outbox.get('10')?.state).toBe('failed');
    expect(commands.at(-1)).toEqual({ type: 'send', convId: 1, clientMsgId: '11', body: 'second' });
  });

  it('a terminal conversation rejection releases other conversations after their history', async () => {
    const { engine, commands } = setup();
    await engine.queueSend({ convId: 2, clientMsgId: '20', body: 'other', ts: 20 });
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [{ convId: 1, lastSeq: 1, readSeq: 0 }, { convId: 2, lastSeq: 1, readSeq: 0 }] });
    engine.handle({ type: 'catchUpRejected', convId: 1, retryable: false });
    expect(commands.some((command) => command.type === 'send')).toBe(false);
    engine.handle({ type: 'history', convId: 2, fromSeq: 0, messages: [{ ...message(1), convId: 2 }] });
    expect(commands.at(-1)).toEqual({ type: 'send', convId: 2, clientMsgId: '20', body: 'other' });
  });

  it('coalesces catch-up rejections into one restart and ignores them once online', () => {
    const { engine, commands, timers } = setup();
    engine.onConnected();
    engine.handle({ type: 'catchUpRejected', retryable: true });
    engine.handle({ type: 'catchUpRejected', convId: 1, retryable: true });
    expect(timers).toHaveLength(1);
    timers[0]!.run();
    expect(commands).toEqual([{ type: 'inbox' }, { type: 'inbox' }]);
    engine.handle({ type: 'inbox', items: [] });
    engine.handle({ type: 'catchUpRejected', retryable: true });
    expect(timers).toHaveLength(1);
  });
});

describe('rejection ownership', () => {
  const entry = (clientMsgId: string) => ({ convId: 1, clientMsgId, body: clientMsgId, ts: 1 });
  it('schedules one resend for repeated retryable errors', async () => {
    const { engine, commands, timers } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    await engine.queueSend(entry('10'));
    engine.handle({ type: 'sendRejected', clientMsgId: '10', retryable: true });
    engine.handle({ type: 'sendRejected', clientMsgId: '10', retryable: true });
    timers.filter((timer) => !timer.cancelled).forEach((timer) => timer.run());
    expect(commands.filter((command) => command.type === 'send')).toHaveLength(2);
  });
  it('ignores a rejection for a queued message that has not been sent', async () => {
    const { engine, commands, timers } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    // Nine queued: eight fill the window, the ninth waits and has not been sent.
    for (let i = 10; i <= 18; i += 1) await engine.queueSend(entry(String(i)));
    engine.handle({ type: 'sendRejected', clientMsgId: '18', retryable: false });
    engine.handle({ type: 'sendRejected', clientMsgId: '18', retryable: true });
    expect(engine.outbox.get('18')?.state).toBe('pending');
    expect(timers).toHaveLength(0);
    expect(commands.filter((command) => command.type === 'send')).toHaveLength(8);
  });
  it('ignores a late terminal error after a retryable error consumed that attempt', async () => {
    const { engine } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    await engine.queueSend(entry('10'));
    await engine.queueSend(entry('11'));
    engine.handle({ type: 'sendRejected', clientMsgId: '10', retryable: true });
    engine.handle({ type: 'sendRejected', clientMsgId: '10', retryable: false });
    expect(engine.outbox.get('10')?.state).toBe('pending');
  });
  it('ignores a named catch-up error for a conversation with no active sync', () => {
    const { engine, timers } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [{ convId: 1, lastSeq: 1, readSeq: 0 }] });
    engine.handle({ type: 'catchUpRejected', convId: 2, retryable: true });
    expect(timers).toHaveLength(0);
  });
  it('ignores a terminal catch-up error while a restart is already scheduled', () => {
    const { engine, commands } = setup();
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [{ convId: 1, lastSeq: 1, readSeq: 0 }] });
    engine.handle({ type: 'catchUpRejected', convId: 1, retryable: true });
    engine.handle({ type: 'catchUpRejected', convId: 1, retryable: false });
    expect(commands.at(-1)?.type).toBe('sync');
    // Remaining offline prevents the outbox from being released by the stale terminal error.
    void engine.queueSend(entry('10'));
    expect(commands.some((command) => command.type === 'send')).toBe(false);
  });
});


it('does not let a cancelled retry callback resend a newer connection attempt', async () => {
  const { engine, commands, timers } = setup();
  engine.onConnected();
  engine.handle({ type: 'inbox', items: [] });
  await engine.queueSend({ convId: 1, clientMsgId: '10', body: 'hello', ts: 1 });
  engine.handle({ type: 'sendRejected', clientMsgId: '10', retryable: true });
  engine.onDisconnected();
  engine.onConnected();
  engine.handle({ type: 'inbox', items: [] });
  commands.length = 0;
  timers[0]!.run();
  expect(commands).toEqual([]);
});
