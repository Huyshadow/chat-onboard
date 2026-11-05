import { describe, expect, it } from 'vitest';
import { createChatEngine } from '../../../src/chat/application/engine';
import type { ChatCommand, ChatEngineDeps } from '../../../src/chat/application/chat-engine';
import type { StoredMessage } from '../../../src/shared/chat-domain';

function setup(overrides: Partial<ChatEngineDeps> = {}) {
  const commands: ChatCommand[] = [];
  const messages: StoredMessage[] = [];
  const timers: { run: () => void; cancelled: boolean }[] = [];
  const engine = createChatEngine({
    user: 'bob',
    historyPageSize: 2,
    send: (command) => { commands.push(command); },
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

const message = (seq: number): StoredMessage => ({ convId: 1, seq, serverMsgId: `s${seq}`, sender: 'alice', body: `message ${seq}`, ts: seq });

describe('chat application without protocol or storage adapters', () => {
  it('holds a new SEND until its outbox has been persisted', async () => {
    let finishSave!: () => void;
    const saved = new Promise<void>((resolve) => { finishSave = resolve; });
    const { engine, commands, messages } = setup({ persistState: () => saved });
    engine.onConnected();
    engine.handle({ type: 'inbox', items: [] });
    commands.length = 0;
    const queued = engine.queueSend({ convId: 1, clientMsgId: '10', body: 'hello', ts: 10 });
    expect(engine.outbox.get('10')?.state).toBe('pending');
    expect(commands).toEqual([]);
    finishSave();
    await queued;
    expect(commands).toEqual([{ type: 'send', convId: 1, clientMsgId: '10', body: 'hello' }]);
    engine.handle({ type: 'accepted', convId: 1, clientMsgId: '10', serverMsgId: 's1', seq: 1, ts: 20 });
    expect(engine.outbox.size).toBe(0);
    expect(messages).toEqual([{ convId: 1, seq: 1, serverMsgId: 's1', sender: 'bob', body: 'hello', ts: 20, clientMsgId: '10' }]);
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
    await engine.queueSend({ convId: 1, clientMsgId: '10', body: 'photo', ts: 10, attachment: { path: '/tmp/photo.png', name: 'photo.png', size: 12, mime: 'image/png', sha256: 'a'.repeat(64) } });
    await engine.queueSend({ convId: 1, clientMsgId: '11', body: 'next', ts: 11 });
    expect(commands).toEqual([]);
    engine.uploaded('10', 'media-1');
    expect(commands).toEqual([{ type: 'send', convId: 1, clientMsgId: '10', body: 'photo', attachment: { mediaId: 'media-1', name: 'photo.png' } }]);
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
  it('retries the same head identity before releasing the next send', async () => {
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
    expect(commands).toEqual([{ type: 'send', convId: 1, clientMsgId: '10', body: 'first' }]);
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
    await engine.queueSend(entry('10'));
    await engine.queueSend(entry('11'));
    engine.handle({ type: 'sendRejected', clientMsgId: '11', retryable: false });
    engine.handle({ type: 'sendRejected', clientMsgId: '11', retryable: true });
    expect(engine.outbox.get('11')?.state).toBe('pending');
    expect(timers).toHaveLength(0);
    expect(commands.filter((command) => command.type === 'send')).toHaveLength(1);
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
