import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FromDb } from '../../../src/db/adapters/control/control-protocol';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createDbRuntime } from '../../../src/db/runtime';
import { createLogger } from '../../../src/platform/logger';
import type { StoredMessage } from '../../../src/shared/ipc/dal';
import { fakePort } from '../../helpers/fake-port';

const sha = 'a'.repeat(64);

function msg(seq: number, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { convId: 1, serverId: seq, serverMsgId: `s${seq}`, sender: 'bob', body: `body ${seq}`, ts: seq, ...extra };
}

describe('db runtime', () => {
  let dir: string;
  let posted: FromDb[];
  let opened: ChatDatabase[];
  const key = randomBytes(32).toString('base64');
  const log = createLogger([]);

  const make = () =>
    createDbRuntime({
      post: (m) => posted.push(m),
      log,
      openDatabase: (opts) => {
        const db = openChatDatabase(opts);
        opened.push(db);
        return db;
      },
    });
  const open = (rt: ReturnType<typeof make>, over: Record<string, unknown> = {}) =>
    rt.handle({ type: 'open', file: join(dir, 'chat.db'), key, user: 'alice', ...over });
  const attach = (rt: ReturnType<typeof make>, role: 'window' | 'chat') => {
    const p = fakePort();
    const portId = randomUUID();
    rt.handle({ type: 'port', role, portId, peerId: 1 }, [p.port]);
    return Object.assign(p, { portId });
  };
  const answered = async (p: ReturnType<typeof fakePort>, n = 1) => {
    await vi.waitFor(() => expect(p.replies.length).toBeGreaterThanOrEqual(n));
    return p.replies;
  };

  beforeEach(() => {
    posted = [];
    opened = [];
    dir = mkdtempSync(join(tmpdir(), 'deskflow-dbrt-'));
  });
  afterEach(() => {
    for (const db of opened) {
      try {
        db.close();
      } catch {
        // already closed by the runtime
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects the old engine’s write after a new port claims the writer epoch', async () => {
    const rt = make();
    open(rt);
    const old = attach(rt, 'chat');
    old.request('claim-old', 'dal:claimWriter', undefined);
    expect((await answered(old))[0]!.result).toMatchObject({ ok: true, data: { epoch: 1 } });
    const fresh = fakePort();
    rt.handle({ type: 'port', role: 'chat', portId: randomUUID(), peerId: 2 }, [fresh.port]);
    fresh.request('claim-new', 'dal:claimWriter', undefined);
    expect((await answered(fresh))[0]!.result).toMatchObject({ ok: true, data: { epoch: 2 } });
    const row = { clientMsgId: '100', convId: 1, body: 'queued', ts: 100, status: 'pending', attempts: 0 };
    fresh.request('save-new', 'dal:writeBatch', [{ op: 'saveUnsent', row }]);
    old.request('save-stale', 'dal:writeBatch', [{ op: 'setStatus', clientMsgId: '100', status: 'failed' }]);
    expect((await answered(fresh, 2))[1]!.result).toMatchObject({ ok: true });
    expect((await answered(old, 2))[1]!.result).toMatchObject({ ok: false, error: { code: 'E_FENCED' } });
    expect(opened[0]!.loadUnsent()).toEqual([row]);
  });

  it.each([true, false])('waits for the external DB owner to leave (clean release: %s)', async (cleanRelease) => {
    const lock = join(dir, 'chat.db.lock');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const lock = process.argv[1];
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      process.send('ready');
      process.on('message', () => {
        if (process.argv[2] === 'true') fs.unlinkSync(lock);
        process.exit(0);
      });
    `, lock, String(cleanRelease)], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(child, 'exit');
    const rt = make();
    try {
      await once(child, 'message');
      open(rt);
      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(posted).toEqual([]);
      child.send('release');
      await exited;
      await vi.waitFor(() => expect(posted).toEqual([{ type: 'opened', ok: true }]));
    } finally {
      child.kill();
      await exited;
      rt.handle({ type: 'close' });
    }
  });

  it('retires the previous window port for the same peer when replacing it', async () => {
    const rt = make(); open(rt);
    const old = attach(rt, 'window');
    const fresh = attach(rt, 'window');
    old.request('old', 'chat:saveDraft', { convId: 1, text: 'stale' });
    fresh.request('fresh', 'chat:loadDraft', { convId: 1 });
    expect((await answered(old))[0]!.result).toMatchObject({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
    expect((await answered(fresh))[0]!.result).toMatchObject({ ok: true, data: { text: '' } });
  });

  it('persists drafts through a window port with exact whitespace', async () => {
    const rt = make();
    open(rt);
    const win = attach(rt, 'window');
    win.request('save', 'chat:saveDraft', { convId: 1, text: '  unsent\n' });
    expect((await answered(win))[0]!.result).toMatchObject({ ok: true, data: { saved: true } });
    win.request('load', 'chat:loadDraft', { convId: 1 });
    expect((await answered(win, 2))[1]!.result).toMatchObject({ ok: true, data: { text: '  unsent\n' } });
  });

  it('quiesces window ports before clearing while chat persistence stays available', async () => {
    const rt = make();
    open(rt);
    opened[0]!.saveDraft(1, 'old');
    const win = attach(rt, 'window');
    const chat = attach(rt, 'chat');
    rt.handle({ type: 'clearDrafts', requestId: 'clear-1' });
    expect(posted.at(-1)).toEqual({ type: 'draftsCleared', requestId: 'clear-1', cleared: true });
    expect(win.closedByServer()).toBe(true);
    expect(opened[0]!.loadDraft(1)).toEqual({ text: '' });
    win.request('late', 'chat:saveDraft', { convId: 1, text: 'late' });
    const next = attach(rt, 'window');
    next.request('new', 'chat:saveDraft', { convId: 1, text: 'new' });
    chat.request('chat', 'dal:saveState', { convs: [{ convId: 1, cursor: 3, lastSeq: 3, readSeq: 0 }] });
    expect((await answered(chat))[0]!.result).toMatchObject({ ok: true });
    expect(opened[0]!.loadDraft(1)).toEqual({ text: '' });
    expect(opened[0]!.load().convs[0]?.cursor).toBe(3);
    open(rt);
    const fresh = attach(rt, 'window');
    fresh.request('save', 'chat:saveDraft', { convId: 1, text: 'fresh' });
    expect((await answered(fresh))[0]!.result).toMatchObject({ ok: true });
  });

  it.each(['timeout', 'port', 'database'] as const)('cancels a running search on %s', async (reason) => {
    const deadline = new AbortController();
    let searchSignal: AbortSignal | undefined;
    const rt = createDbRuntime({
      post: (m) => posted.push(m), log,
      timeoutSignal: () => deadline.signal,
      openDatabase: (opts) => {
        const db = openChatDatabase(opts);
        opened.push(db);
        return { ...db, search: async (_query, signal) => {
          searchSignal = signal;
          await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
          signal?.throwIfAborted();
          return { hits: [] };
        } };
      },
    });
    open(rt);
    const win = attach(rt, 'window');
    win.request('search', 'chat:search', { query: 'absent' });
    await vi.waitFor(() => expect(searchSignal).toBeDefined());
    if (reason === 'timeout') deadline.abort();
    else if (reason === 'port') win.pageGone();
    else open(rt);
    expect(searchSignal!.aborted).toBe(true);
  });

  it('answers chat:messages on a window port and dal:load on a chat port after open, in the channel shapes', async () => {
    const rt = make();
    open(rt);
    expect(posted).toEqual([{ type: 'opened', ok: true }]);
    const chat = attach(rt, 'chat');
    chat.request('c1', 'dal:appendPage', { convId: 1, messages: [msg(1), msg(2)], meta: { convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 } });
    chat.request('c2', 'dal:load', undefined);
    const replies = await answered(chat, 2);
    expect(replies.find((r) => r.id === 'c1')!.result).toMatchObject({ ok: true, data: { stored: 2 } });
    expect(replies.find((r) => r.id === 'c2')!.result).toMatchObject({
      ok: true,
      data: { convs: [{ convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 }] },
    });

    const win = attach(rt, 'window');
    win.request('w1', 'chat:messages', { convId: 1, limit: 10 });
    const [reply] = await answered(win);
    expect(reply!.result).toMatchObject({ ok: true, data: { hasMore: false, messages: [{ seq: 1 }, { seq: 2 }] } });
  });

  it('a window port asking dal:saveState or dal:writeBatch gets E_VALIDATION and nothing is written', async () => {
    const rt = make();
    open(rt);
    const win = attach(rt, 'window');
    win.request('w1', 'dal:saveState', { convs: [{ convId: 1, cursor: 9, lastSeq: 9, readSeq: 0 }] });
    win.request('w2', 'dal:writeBatch', [{ op: 'saveUnsent', row: { clientMsgId: '1', convId: 1, body: 'x', ts: 1, status: 'pending', attempts: 0 } }]);
    const replies = await answered(win, 2);
    for (const reply of replies) expect(reply.result).toMatchObject({ ok: false, error: { code: 'E_VALIDATION' } });
    expect(opened[0]!.load()).toEqual({ convs: [] });
    expect(opened[0]!.loadUnsent()).toEqual([]);
  });

  it('a port attached before open answers busy, then works once opened', async () => {
    const rt = make();
    const chat = attach(rt, 'chat');
    chat.request('c1', 'dal:load', undefined);
    const [first] = await answered(chat);
    expect(first!.result).toMatchObject({ ok: false, error: { code: 'E_DB_UNAVAILABLE', retryable: true } });

    const win = attach(rt, 'window');
    win.request('w1', 'chat:conversations', undefined);
    expect((await answered(win))[0]!.result).toMatchObject({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE', retryable: true } });

    open(rt);
    const again = attach(rt, 'chat');
    again.request('c2', 'dal:load', undefined);
    expect((await answered(again))[0]!.result).toMatchObject({ ok: true });
  });

  it('closes a port whose reply cannot be delivered, so a dead page stops holding a slot', async () => {
    const rt = make();
    open(rt);
    const p = fakePort({ failPost: true });
    rt.handle({ type: 'port', role: 'chat', portId: randomUUID(), peerId: 1 }, [p.port]);
    p.request('c1', 'dal:load', undefined);
    await vi.waitFor(() => expect(p.closedByServer()).toBe(true));
  });

  it('a re-open and a close close every port attached under the old database; a later port works', async () => {
    const rt = make();
    open(rt);
    const old = attach(rt, 'chat');
    const oldWin = attach(rt, 'window');
    const gone = attach(rt, 'window');
    gone.pageGone();
    open(rt, { user: 'carol' });
    expect(old.closedByServer()).toBe(true);
    expect(oldWin.closedByServer()).toBe(true);
    expect(gone.closedByServer()).toBe(false);
    const fresh = attach(rt, 'chat');
    fresh.request('c1', 'dal:load', undefined);
    expect((await answered(fresh))[0]!.result).toMatchObject({ ok: true });
    expect(fresh.closedByServer()).toBe(false);
    rt.handle({ type: 'close' });
    expect(fresh.closedByServer()).toBe(true);
  });

  it('a bad key length answers opened ok:false E_DB_OPEN_FAILED and opens nothing', async () => {
    const rt = make();
    open(rt, { key: Buffer.alloc(16).toString('base64').padEnd(44, 'A') });
    expect(posted).toEqual([{ type: 'opened', ok: false, code: 'E_DB_OPEN_FAILED' }]);
    expect(opened).toEqual([]);
    const chat = attach(rt, 'chat');
    chat.request('c1', 'dal:load', undefined);
    expect((await answered(chat))[0]!.result).toMatchObject({ ok: false, error: { code: 'E_DB_UNAVAILABLE' } });
  });

  it('a database made with another key answers opened ok:false E_DB_KEY and opens nothing', () => {
    const rt = make();
    open(rt);
    rt.handle({ type: 'close' });
    posted = [];
    open(rt, { key: randomBytes(32).toString('base64') });
    expect(posted).toEqual([{ type: 'opened', ok: false, code: 'E_DB_KEY' }]);
  });

  it('mediaInfo answers null when closed and the record when stored', async () => {
    const rt = make();
    const mediaId = randomUUID();
    rt.handle({ type: 'mediaInfo', requestId: 'r1', mediaId });
    expect(posted.at(-1)).toEqual({ type: 'mediaInfo', requestId: 'r1', media: null });

    open(rt);
    const attachment = { mediaId, name: 'a.png', size: 12, mime: 'image/png', sha256: sha };
    opened[0]!.appendPage({ convId: 1, messages: [msg(1, { attachment })], meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 } });
    rt.handle({ type: 'mediaInfo', requestId: 'r2', mediaId });
    expect(posted.at(-1)).toEqual({ type: 'mediaInfo', requestId: 'r2', media: attachment });
    rt.handle({ type: 'mediaInfo', requestId: 'r3', mediaId: randomUUID() });
    expect(posted.at(-1)).toEqual({ type: 'mediaInfo', requestId: 'r3', media: null });
  });

  it('close checkpoints, posts closed, and closes the ports', async () => {
    const checkpoint = vi.fn();
    const rt = createDbRuntime({
      post: (m) => posted.push(m),
      log,
      openDatabase: (opts) => {
        const db = openChatDatabase(opts);
        opened.push(db);
        return { ...db, checkpoint: () => (checkpoint(), db.checkpoint()) };
      },
    });
    open(rt);
    const chat = attach(rt, 'chat');
    rt.handle({ type: 'close' });
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(posted.at(-1)).toEqual({ type: 'closed' });
    expect(chat.closedByServer()).toBe(true);
  });


});
