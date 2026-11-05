import { describe, expect, it, vi } from 'vitest';
import { createChatEngine } from '../../../src/chat/application/engine';
import type { ChatCommand } from '../../../src/chat/application/chat-engine';

const attachment = { source: 'token', name: 'a.png', size: 1, mime: 'image/png' };
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function rig() {
  let saving: unknown = true;
  let current = true;
  const sent: ChatCommand[] = [];
  const changed = vi.fn();
  const engine = createChatEngine({ user: 'bob', historyPageSize: 100,
    send: (command) => sent.push(command), persistMessage() {}, persistState: () => saving,
    changed, phase() {}, isCurrent: () => current });
  engine.onConnected();
  engine.handle({ type: 'inbox', items: [] });
  return { engine, sent, changed, save: (value: unknown) => { saving = value; }, retire: () => { current = false; } };
}

describe('attachment outcome durability', () => {
  it('holds the attachment and following text until its upload result is durable', async () => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    const saving = gate<boolean>();
    t.save(saving.promise);
    t.engine.uploaded('1', 'media');
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
    // Reconnect must not bypass the in-progress save.
    t.engine.onDisconnected();
    t.engine.onConnected();
    t.engine.handle({ type: 'inbox', items: [] });
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
    saving.resolve(true);
    await settle();
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([
      { type: 'send', convId: 1, clientMsgId: '1', body: '', attachment: { mediaId: 'media', name: 'a.png' } },
    ]);
  });

  it.each(['false', 'result', 'rejection'])('keeps the queue blocked after an upload-result save fails (%s)', async (failure) => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    t.save(failure === 'false' ? false : failure === 'result' ? { ok: false } : Promise.reject(new Error('disk full')));
    t.engine.uploaded('1', 'media');
    await settle();
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
    expect(t.engine.outbox.get('1')).toMatchObject({ state: 'uploading' });
    t.save(true);
    t.engine.uploaded('1', 'media');
    await settle();
    expect(t.sent.at(-1)).toMatchObject({ type: 'send', clientMsgId: '1' });
  });

  it('does not release following text until the failed upload outcome is durable', async () => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    const saving = gate<boolean>();
    t.save(saving.promise);
    t.engine.uploadFailed('1');
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
    saving.resolve(true);
    await settle();
    expect(t.sent.at(-1)).toMatchObject({ type: 'send', clientMsgId: '2' });
  });

  it('does not publish a hash save that finishes after session retirement', async () => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    const saving = gate<boolean>();
    t.save(saving.promise);
    const hash = t.engine.recordAttachmentHash('1', 'a'.repeat(64));
    t.changed.mockClear();
    t.retire();
    saving.resolve(true);
    expect(await hash).toBe(false);
    expect(t.engine.outbox.get('1')?.attachment?.sha256).toBeUndefined();
    expect(t.changed).not.toHaveBeenCalled();
  });

  it('does not release a completed upload save into a retired session', async () => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    const saving = gate<boolean>();
    t.save(saving.promise);
    t.engine.uploaded('1', 'media');
    t.changed.mockClear();
    t.retire();
    saving.resolve(true);
    await settle();
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
    expect(t.changed).not.toHaveBeenCalled();
  });

  it('restores an uploading head if recording its failure fails', async () => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    t.save(Promise.resolve(false));
    t.engine.uploadFailed('1');
    expect(t.engine.discard('1')).toBe(false);
    expect(t.engine.retry('1')).toBe(false);
    await settle();
    expect(t.engine.outbox.get('1')?.state).toBe('uploading');
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
  });
});
