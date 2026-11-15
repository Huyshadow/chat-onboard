import { describe, expect, it, vi } from 'vitest';
import { createAttachmentCoordinator } from '../../../src/chat/application/attachments';
import type { AttachmentUpload } from '../../../src/chat/application/attachment-ports';
import { createFakeScheduler } from '../../helpers/fake-scheduler';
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
    // dev_seq/inc numbering is pinned in chat-engine.test.ts; this file is about when sends are released.
    send: (command) => sent.push(command.type === 'send' ? ((({ devSeq: _d, inc: _i, ...rest }) => rest)(command) as ChatCommand) : command), persistMessage() {}, persistState: () => saving,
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
    void t.engine.uploaded('1', 'media');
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
      { type: 'send', convId: 1, clientMsgId: '2', body: 'after' },
    ]);
  });

  it.each(['false', 'result', 'rejection'])('keeps the queue blocked after an upload-result save fails (%s)', async (failure) => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    t.save(failure === 'false' ? false : failure === 'result' ? { ok: false } : Promise.reject(new Error('disk full')));
    void t.engine.uploaded('1', 'media');
    await settle();
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
    expect(t.engine.outbox.get('1')).toMatchObject({ state: 'uploading' });
    t.save(true);
    void t.engine.uploaded('1', 'media');
    await settle();
    expect(t.sent.filter((command) => command.type === 'send').map((command) => command.type === 'send' && command.clientMsgId)).toEqual(['1', '2']);
  });

  it('does not release following text until the failed upload outcome is durable', async () => {
    const t = rig();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    const saving = gate<boolean>();
    t.save(saving.promise);
    void t.engine.uploadFailed('1');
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
    void t.engine.uploaded('1', 'media');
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
    void t.engine.uploadFailed('1');
    expect(t.engine.discard('1')).toBe(false);
    expect(t.engine.retry('1')).toBe(false);
    await settle();
    expect(t.engine.outbox.get('1')?.state).toBe('uploading');
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
  });
});


function coordinated(uploadResult: () => AttachmentUpload = () => ({ ok: true, mediaId: 'media' })) {
  const t = rig();
  const scheduler = createFakeScheduler();
  let uploads = 0;
  let sourceHash = 'a'.repeat(64);
  const failures: string[] = [];
  const coordinator = createAttachmentCoordinator({
    entries: () => [...t.engine.outbox.values()],
    entry: (id) => t.engine.outbox.get(id),
    recordHash: (id, sha256) => t.engine.recordAttachmentHash(id, sha256),
    uploaded: (id, mediaId) => t.engine.uploaded(id, mediaId),
    uploadFailed: (id) => t.engine.uploadFailed(id),
    retryEntry: (id) => t.engine.retry(id),
    inspect: async () => ({ isFile: true, size: 1 }),
    hash: async () => sourceHash,
    upload: async () => { uploads++; return uploadResult(); },
    schedule: scheduler.schedule,
    now: scheduler.now,
    progress() {},
    onFailed: (_id, reason) => { failures.push(reason); },
  });
  return { ...t, coordinator, scheduler, failures, uploads: () => uploads,
    sourceHash: (value: string) => { sourceHash = value; } };
}

describe('autonomous attachment durability recovery', () => {
  it.each(['success', 'failure'] as const)('recovers a %s outcome save that fails after disconnect and reconnect', async (outcome) => {
    const saving = gate<boolean>();
    const t = coordinated(() => {
      t.save(saving.promise);
      return outcome === 'success' ? { ok: true, mediaId: 'media' } : { ok: false, retryable: false, reason: 'not_found' };
    });
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    t.coordinator.kick(true);
    await settle();
    t.coordinator.kick(false);
    t.coordinator.kick(true);
    t.save(true);
    saving.resolve(false);
    await settle();
    t.scheduler.runAll();
    await settle();
    expect(t.uploads()).toBe(1);
    expect(t.engine.outbox.get('1')?.state).toBe(outcome === 'success' ? 'pending' : 'failed');
    expect(t.scheduler.pending()).toBe(0);
  });

  it('retries a failed first-hash save and releases the same queued attachment without reconnecting', async () => {
    const t = coordinated();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    t.save(false);
    t.coordinator.kick(true);
    await settle();
    expect(t.uploads()).toBe(0);
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([]);
    expect(t.scheduler.pending()).toBe(1);
    t.save(true);
    t.scheduler.runAll();
    await settle();
    expect(t.uploads()).toBe(1);
    expect(t.engine.outbox.get('1')).toMatchObject({ state: 'pending', attachment: { sha256: 'a'.repeat(64), mediaId: 'media' } });
    expect(t.sent.filter((command) => command.type === 'send')).toEqual([
      { type: 'send', convId: 1, clientMsgId: '1', body: '', attachment: { mediaId: 'media', name: 'a.png' } },
      { type: 'send', convId: 1, clientMsgId: '2', body: 'after' },
    ]);
  });

  it('retries saving a completed upload without inspecting or transferring its source again', async () => {
    const t = coordinated(() => { t.save(false); return { ok: true, mediaId: 'media' }; });
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    t.coordinator.kick(true);
    await settle();
    expect(t.engine.outbox.get('1')?.state).toBe('uploading');
    expect(t.scheduler.pending()).toBe(1);
    t.sourceHash('b'.repeat(64));
    t.save(true);
    t.scheduler.runAll();
    await settle();
    expect(t.uploads()).toBe(1);
    expect(t.engine.outbox.get('1')).toMatchObject({ state: 'pending', attachment: { mediaId: 'media' } });
    expect(t.sent.at(-1)).toMatchObject({ type: 'send', clientMsgId: '1' });
  });

  it('retries saving a terminal upload failure before releasing following text', async () => {
    const t = coordinated(() => { t.save(false); return { ok: false, retryable: false, reason: 'not_found' }; });
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    await t.engine.queueSend({ clientMsgId: '2', convId: 1, body: 'after', ts: 2 });
    t.coordinator.kick(true);
    await settle();
    expect(t.scheduler.pending()).toBe(1);
    expect(t.failures).toEqual([]);
    t.save(true);
    t.scheduler.runAll();
    await settle();
    expect(t.engine.outbox.get('1')?.state).toBe('failed');
    expect(t.uploads()).toBe(1);
    expect(t.failures).toEqual(['not_found']);
    expect(t.sent.at(-1)).toMatchObject({ type: 'send', clientMsgId: '2' });
  });

  it('bounds automatic storage retries and permits a later kick to recover', async () => {
    const t = coordinated();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    t.save(false);
    t.coordinator.kick(true);
    await settle();
    for (let retry = 0; retry < 8; retry++) { t.scheduler.runAll(); await settle(); }
    expect(t.scheduler.pending()).toBe(0);
    expect(t.failures).toEqual(['persistence_unavailable']);
    expect(t.uploads()).toBe(0);
    expect(t.engine.outbox.get('1')?.state).toBe('uploading');
    t.save(true);
    t.coordinator.kick(true);
    await settle();
    expect(t.uploads()).toBe(1);
    expect(t.engine.outbox.get('1')?.state).toBe('pending');
  });

  it('rejects a changed source after an uncertain first-hash save', async () => {
    const t = coordinated();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    t.save(false);
    t.coordinator.kick(true);
    await settle();
    t.sourceHash('b'.repeat(64));
    t.save(true);
    t.scheduler.runAll();
    await settle();
    expect(t.uploads()).toBe(0);
    expect(t.engine.outbox.get('1')?.state).toBe('failed');
    expect(t.failures).toEqual(['E_ATTACHMENT_UNREADABLE']);
  });

  it('cancels a scheduled storage retry when the coordinator stops', async () => {
    const t = coordinated();
    await t.engine.queueSend({ clientMsgId: '1', convId: 1, body: '', ts: 1, attachment });
    t.save(false);
    t.coordinator.kick(true);
    await settle();
    expect(t.scheduler.pending()).toBe(1);
    t.coordinator.stop();
    t.save(true);
    t.scheduler.runAll();
    await settle();
    expect(t.uploads()).toBe(0);
    expect(t.scheduler.pending()).toBe(0);
  });
});
