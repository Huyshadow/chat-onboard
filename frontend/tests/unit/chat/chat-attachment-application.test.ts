import { describe, expect, it, vi } from 'vitest';
import type { OutboxEntry } from '../../../src/chat/application/engine/persistence';
import { createAttachmentCoordinator, MAX_ATTACHMENT_RETRIES } from '../../../src/chat/application/attachments/attachments';
import type { AttachmentDeps, AttachmentUpload } from '../../../src/chat/application/attachments/attachment-ports';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

const FILE = { source: 'source-1', name: 'cat.png', size: 6, mime: 'image/png' };
const SHA = 'a'.repeat(64);
const entry = (clientMsgId: string, patch: Partial<OutboxEntry> = {}): OutboxEntry => ({ clientMsgId, convId: 1, body: '', ts: Number(clientMsgId), state: 'uploading', attachment: FILE, ...patch });

function setup(overrides: Partial<AttachmentDeps> = {}) {
  const entries = new Map<string, OutboxEntry>();
  const done: [string, string][] = [];
  const failed: string[] = [];
  const savedHashes: [string, string][] = [];
  const progress: [string, number, number][] = [];
  const schedule = createFakeScheduler();
  let hash = SHA;
  let saveOutcomes = true;
  let inspect: { isFile: boolean; size: number } | null = { isFile: true, size: 6 };
  let uploadResult: AttachmentUpload = { ok: true, mediaId: 'media-1' };
  const deps: AttachmentDeps = {
    entries: () => [...entries.values()].map((item) => ({ ...item, ...(item.attachment && { attachment: { ...item.attachment } }) })),
    entry: (id) => entries.get(id),
    recordHash: async (id, sha256) => (savedHashes.push([id, sha256]), true),
    uploaded: (id, mediaId) => {
      if (!saveOutcomes) return false;
      done.push([id, mediaId]);
      const item = entries.get(id);
      if (item) item.state = 'pending';
      return true;
    },
    uploadFailed: (id) => {
      if (!saveOutcomes) return false;
      failed.push(id);
      const item = entries.get(id);
      if (item) item.state = 'failed';
      return true;
    },
    retryEntry: (id) => {
      const item = entries.get(id);
      if (!item || item.state !== 'failed') return false;
      item.state = item.attachment?.mediaId ? 'pending' : 'uploading';
      return true;
    },
    inspect: async () => inspect,
    hash: async () => hash,
    upload: async (_item, _signal, onProgress) => { onProgress(6, 6); return uploadResult; },
    schedule: schedule.schedule,
    progress: (id, sent, total) => progress.push([id, sent, total]),
    now: () => 1000,
    ...overrides,
  };
  const coordinator = createAttachmentCoordinator(deps);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return { setOutcomePersistence: (value: boolean) => { saveOutcomes = value; }, coordinator, entries, done, failed, savedHashes, progress, schedule, settle, setHash: (next: string) => { hash = next; }, setInspect: (next: typeof inspect) => { inspect = next; }, setUpload: (next: AttachmentUpload) => { uploadResult = next; } };
}

describe('attachment application', () => {
  it('replays a successful upload outcome without uploading again if the outcome save needs retrying', async () => {
    const upload = vi.fn<AttachmentDeps['upload']>(async () => ({ ok: true, mediaId: 'media-1' }));
    const t = setup({ upload });
    t.entries.set('1', entry('1'));
    t.setOutcomePersistence(false);
    t.coordinator.kick(true);
    await t.settle();
    // The entry remains uploading when recording its outcome fails.
    t.coordinator.kick(false);
    t.setOutcomePersistence(true);
    t.coordinator.kick(true);
    await t.settle();
    expect(upload).toHaveBeenCalledOnce();
    expect(t.done).toEqual([['1', 'media-1']]);
  });

  it('replays an exhausted failure without resetting its upload budget when persistence needs retrying', async () => {
    const upload = vi.fn<AttachmentDeps['upload']>(async () => ({ ok: false, retryable: true, reason: 'unavailable' }));
    const t = setup({ upload });
    t.entries.set('1', entry('1'));
    t.setOutcomePersistence(false);
    t.coordinator.kick(true);
    await t.settle();
    for (let retry = 0; retry < MAX_ATTACHMENT_RETRIES; retry++) { t.schedule.runAll(); await t.settle(); }
    expect(upload).toHaveBeenCalledTimes(5);
    t.coordinator.kick(false);
    t.setOutcomePersistence(true);
    t.coordinator.kick(true);
    await t.settle();
    expect(upload).toHaveBeenCalledTimes(5);
    expect(t.failed).toEqual(['1']);
  });

  it('records the hash through the application and uploads only after durable hash confirmation', async () => {
    const recordHash = vi.fn(async () => true);
    const upload = vi.fn<AttachmentDeps['upload']>(async () => ({ ok: true, mediaId: 'media-1' }));
    const t = setup({ recordHash, upload });
    t.entries.set('1', entry('1'));
    t.coordinator.kick(true);
    await t.settle();
    expect(recordHash).toHaveBeenCalledWith('1', SHA);
    expect(upload).toHaveBeenCalledOnce();
    expect(t.done).toEqual([['1', 'media-1']]);
  });

  it('does not upload a first hash until saving it succeeds', async () => {
    const upload = vi.fn<AttachmentDeps['upload']>();
    const t = setup({ recordHash: async () => false, upload });
    t.entries.set('1', entry('1'));
    t.coordinator.kick(true);
    await t.settle();
    expect(upload).not.toHaveBeenCalled();
    expect(t.failed).toEqual([]);
  });

  it('fails missing, non-file, and size-changed sources without uploading', async () => {
    const t = setup();
    t.entries.set('1', entry('1', { attachment: { ...FILE, size: 7 } }));
    t.entries.set('2', entry('2'));
    t.setInspect(null);
    t.coordinator.kick(true);
    await t.settle();
    expect(t.failed.sort()).toEqual(['1', '2']);
  });

  it('rejects a same-size source whose content changed after its hash was recorded', async () => {
    const t = setup();
    t.entries.set('1', entry('1', { attachment: { ...FILE, sha256: SHA } }));
    t.setHash('b'.repeat(64));
    t.coordinator.kick(true);
    await t.settle();
    expect(t.failed).toEqual(['1']);
    expect(t.done).toEqual([]);
  });

  it('resumes an offline upload and retries an unavailable service four times after the first attempt', async () => {
    const t = setup({ upload: async () => ({ ok: false, retryable: true, reason: 'unavailable' }) });
    t.entries.set('1', entry('1'));
    t.coordinator.kick(false);
    expect(t.schedule.pending()).toBe(0);
    t.coordinator.kick(true);
    await t.settle();
    for (let retry = 0; retry < MAX_ATTACHMENT_RETRIES; retry += 1) {
      expect(t.failed).toEqual([]);
      t.schedule.runAll();
      await t.settle();
    }
    expect(t.failed).toEqual(['1']);
    expect(t.schedule.pending()).toBe(0);
  });

  it('keeps retry backoff when kicked repeatedly', async () => {
    const upload = vi.fn<AttachmentDeps['upload']>(async () => ({ ok: false, retryable: true, reason: 'unavailable' }));
    const t = setup({ upload });
    t.entries.set('1', entry('1'));
    t.coordinator.kick(true);
    await t.settle();
    t.coordinator.kick(true);
    t.coordinator.kick(true);
    await t.settle();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(t.schedule.pending()).toBe(1);
    t.coordinator.stop();
    expect(t.schedule.pending()).toBe(0);
  });

  it('can pause and resume on reconnect without discarding the uploading entry', async () => {
    let release!: (value: AttachmentUpload) => void;
    const upload = vi.fn<AttachmentDeps['upload']>(() => new Promise((resolve) => { release = resolve; }));
    const u = setup({ upload });
    u.entries.set('1', entry('1'));
    u.coordinator.kick(true);
    await u.settle();
    u.coordinator.kick(false);
    release({ ok: true, mediaId: 'late' });
    await u.settle();
    expect(u.done).toEqual([]);
    u.coordinator.kick(true);
    await u.settle();
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale completion after the attachment coordinator stops', async () => {
    let release!: (value: AttachmentUpload) => void;
    const t = setup({ upload: () => new Promise((resolve) => { release = resolve; }) });
    t.entries.set('1', entry('1'));
    t.coordinator.kick(true);
    await t.settle();
    t.coordinator.stop();
    release({ ok: true, mediaId: 'late' });
    await t.settle();
    expect(t.done).toEqual([]);
    expect(t.failed).toEqual([]);
  });
});
