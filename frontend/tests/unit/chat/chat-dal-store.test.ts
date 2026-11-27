import { afterEach, describe, expect, it } from 'vitest';
import { DalError, openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { openPersistenceHarness as openDalStore } from '../../helpers/persistence-harness';
import { createLogger } from '../../../src/platform/logger';
import { ChatSnapshot, WriteOp, type StoredMessage, type UnsentRow } from '../../../src/shared/ipc/dal';
import { MAX_DAL_CONVS } from '../../../src/shared/limits';
import { createPortClient, type PortClient, type PortEnd } from '../../../src/shared/ipc/port-client';
import type { PortRequest } from '../../../src/shared/ipc/port-frame';
import { openDalLink, type DalLink } from '../../helpers/dal-link';

const REQ = '99999999-0000-4000-8000-0000000000aa';
const msg = (convId: number, seq: number): StoredMessage => ({ convId, serverId: seq, serverMsgId: `s${seq}`, sender: 'alice', body: `b${seq}`, ts: seq });

let links: DalLink[] = [];
afterEach(() => {
  for (const l of links) l.close();
  links = [];
});
const link = () => {
  const l = openDalLink();
  links.push(l);
  return l;
};

function logs() {
  const lines: Record<string, unknown>[] = [];
  return { lines, log: createLogger([(l) => lines.push(JSON.parse(l) as Record<string, unknown>)]) };
}

function scripted(answer: (channel: string, payload: unknown) => Record<string, unknown>, opts: { hold?: (channel: string, payload: unknown) => Promise<void> | undefined; failPost?: (channel: string) => boolean; unsent?: true } = {}) {
  const requests: PortRequest[] = [];
  let listener: (event: { data: unknown }) => void = () => undefined;
  const end: PortEnd = {
    postMessage: (m) => {
      const req = m as PortRequest;
      if (opts.failPost?.(req.channel)) throw new Error('port is closed');
      requests.push(req);
      const { correlationId, payload } = req.envelope as { correlationId: string; payload: unknown };
      // Schema v8: the store also reads the unsent rows and the last id at open; unless `unsent` says the script answers
      // those itself, there are none.
      const none: Record<string, Record<string, unknown>> = { 'dal:loadUnsent': { ok: true, data: [] }, 'dal:maxClientMsgId': { ok: true, data: { clientMsgId: '' } } };
      const reply = req.channel === 'dal:claimWriter' ? { ok: true, data: { epoch: 1 } } : (!opts.unsent && none[req.channel]) || answer(req.channel, payload);
      void Promise.resolve(opts.hold?.(req.channel, payload)).then(() => listener({ data: { id: req.id, result: { ...reply, correlationId } } }));
    },
    addEventListener: (_t, l) => (listener = l),
    start: () => undefined,
    close: () => undefined,
  };
  const client: PortClient = createPortClient({ requestPort: async () => true, unavailable: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' } });
  client.attach(end);
  return { client, requests, end };
}

const refused = { ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding', retryable: true } };
const empty: ChatSnapshot = { convs: [] };

describe('dal store', () => {
  it('returns detached load snapshots and commits append metadata from its captured batch', async () => {
    const t = scripted((channel) => {
      if (channel === 'dal:appendPage') return { ok: true, data: { stored: 1 } };
      return { ok: true, data: { ...empty, convs: [{ convId: 1, cursor: 2, lastSeq: 2, readSeq: 0 }] } };
    });
    const store = await openChatPersistence(t.client, logs().log);
    const first = await store.load();
    first.convs.get(1)!.cursor = 99;
    const second = await store.load();
    expect(second.convs.get(1)?.cursor).toBe(2);
    const result = await store.append({ batchId: 4, generation: 3, observedConversationRevision: 7, convId: 1, messages: [msg(1, 3)], proposed: { cursor: 3, lastSeq: 3, readSeq: 0 } });
    expect(result).toEqual({ batchId: 4, generation: 3, observedConversationRevision: 7, ok: true, committed: { cursor: 3, lastSeq: 3, readSeq: 0 } });
    expect(t.requests.at(-1)?.envelope).toMatchObject({ payload: { meta: { cursor: 3, lastSeq: 3 } } });
  });

  it('forwards a detached save snapshot without owning cursor recovery policy', async () => {
    let releaseAppend!: () => void;
    const gate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const t = scripted((channel) => {
      if (channel === 'dal:appendPage') return { ok: true, data: { stored: 1 } };
      if (channel === 'dal:saveState') return { ok: true, data: { saved: true } };
      return { ok: true, data: { ...empty, convs: [{ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 }] } };
    }, { hold: (channel) => channel === 'dal:appendPage' ? gate : undefined });
    const store = await openChatPersistence(t.client, logs().log);
    const stale = await store.load();
    const append = store.append({ batchId: 1, generation: 1, observedConversationRevision: 2, convId: 1, messages: [msg(1, 2)], proposed: { cursor: 2, lastSeq: 2, readSeq: 0 } });
    const save = store.save(stale);
    releaseAppend();
    expect((await append).ok).toBe(true);
    expect(await save).toEqual({ ok: true });
    const saveRequest = t.requests.find((request) => request.channel === 'dal:saveState');
    expect(saveRequest?.envelope).toMatchObject({ payload: { convs: [{ convId: 1, cursor: 1, lastSeq: 1 }] } });
  });
  it('maps a bounded append batch to the strict DAL contract', async () => {
    const t = scripted((channel) => channel === 'dal:appendPage' ? { ok: true, data: { stored: 100 } } : { ok: true, data: { ...empty } });
    const store = await openChatPersistence(t.client, logs().log);
    const result = await store.append({ batchId: 5, generation: 1, observedConversationRevision: 8, convId: 1, messages: Array.from({ length: 100 }, (_, index) => msg(1, index + 1)), proposed: { cursor: 100, lastSeq: 100, readSeq: 0 } });
    expect(result.ok).toBe(true);
    const pages = t.requests.filter((request) => request.channel === 'dal:appendPage');
    expect(pages).toHaveLength(1);
    expect((pages[0]?.envelope as { payload: { meta: Record<string, unknown>; messages: unknown[] } }).payload).toEqual(
      { convId: 1, meta: { convId: 1, cursor: 100, lastSeq: 100, readSeq: 0 }, messages: expect.any(Array) },
    );
    expect(pages[0]?.envelope).not.toHaveProperty('payload.meta.above');
  });
  it('saveState sends at most MAX_DAL_CONVS conversations and warns, so a server that names more can never block the unsent rows', async () => {
    const t = scripted((channel, payload) => {
      if (channel === 'dal:writeBatch') return WriteOp.array().safeParse(payload).success ? { ok: true, data: { saved: true } } : { ok: false, error: { code: 'E_VALIDATION', message: 'bad ops', retryable: false } };
      if (channel !== 'dal:saveState') return { ok: true, data: empty };
      return ChatSnapshot.safeParse(payload).success ? { ok: true, data: { saved: true } } : { ok: false, error: { code: 'E_VALIDATION', message: 'bad snapshot', retryable: false } };
    });
    const { log, lines } = logs();
    const store = await openDalStore(t.client, log);
    for (let id = 1; id <= MAX_DAL_CONVS + 5; id += 1) store.convs.set(id, { cursor: id, lastSeq: id, readSeq: 0 });
    store.outbox.set('1700000000005', { clientMsgId: '1700000000005', convId: 1, body: 'hi', ts: 1, state: 'pending' });
    store.ids.last = 1_700_000_000_005;
    expect(await store.saveState()).toBe(true);
    const sent = t.requests.find((r) => r.channel === 'dal:saveState')!.envelope as { payload: ChatSnapshot };
    expect(sent.payload.convs).toHaveLength(MAX_DAL_CONVS);
    expect(sent.payload.convs[0]).toEqual({ convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 });
    const batch = t.requests.find((r) => r.channel === 'dal:writeBatch')!.envelope as { payload: WriteOp[] };
    expect(batch.payload).toEqual([{ op: 'saveUnsent', row: { clientMsgId: '1700000000005', convId: 1, body: 'hi', ts: 1, status: 'pending', attempts: 0 } }]);
    expect(lines.filter((l) => l['event'] === 'chat.convs_capped')).toEqual([expect.objectContaining({ dropped: 5, cap: MAX_DAL_CONVS })]);
  });

  it('loads convs from dal:load, the unsent rows from dal:loadUnsent and the last id from dal:maxClientMsgId', async () => {
    const snapshot: ChatSnapshot = { convs: [{ convId: 1, cursor: 4, lastSeq: 6, readSeq: 2 }] };
    const unsent: UnsentRow[] = [{ clientMsgId: '1700000000005', convId: 1, body: 'hi', ts: 1, status: 'failed', attempts: 5 }];
    const t = scripted((channel) => ({
      ok: true, data: channel === 'dal:loadUnsent' ? unsent : channel === 'dal:maxClientMsgId' ? { clientMsgId: '1700000000009' } : snapshot,
    }), { unsent: true });
    const store = await openDalStore(t.client, logs().log);
    expect(store.convs.get(1)).toEqual({ cursor: 4, lastSeq: 6, readSeq: 2 });
    expect([...store.outbox.values()]).toEqual([{ clientMsgId: '1700000000005', convId: 1, body: 'hi', ts: 1, state: 'failed', attempts: 5 }]);
    expect(store.ids.recent).toEqual(new Map());
    expect(store.ids.last).toBe(1_700_000_000_009);
  });

  it('saveState round-trips through dal:saveState and flush waits for the saves', async () => {
    const l = link();
    const store = await openDalStore(l.client, logs().log);
    store.convs.set(1, { cursor: 2, lastSeq: 2, readSeq: 1 });
    await store.applyUpdates({ messages: [msg(1, 1), msg(1, 2)], syncedIds: new Map([[1, 2]]), pts: 2 });
    store.outbox.set('1700000000007', { clientMsgId: '1700000000007', convId: 1, body: 'queued', ts: 3, state: 'uploading', attachment: { source: store.sources.register('/a.png'), name: 'a.png', size: 5, mime: 'image/png' } });
    store.ids.last = 1_700_000_000_007;
    store.ids.recent.set(REQ, '1700000000007');
    void store.saveState();
    await store.flush();

    const reopened = await openDalStore(l.client, logs().log);
    expect(reopened.convs.get(1)).toEqual({ cursor: 2, lastSeq: 2, readSeq: 1 });
    const restoredAttachment = reopened.outbox.get('1700000000007')!.attachment!;
    expect(restoredAttachment).not.toHaveProperty('path');
    expect(reopened.sources.resolve(restoredAttachment.source)).toBe('/a.png');
    expect(restoredAttachment).toMatchObject({ name: 'a.png', size: 5, mime: 'image/png' });
    // Schema v8: the last id is the highest one used (the unsent row); request keys are not kept across a restart.
    expect(reopened.ids.last).toBe(1_700_000_000_007);
    expect(reopened.ids.recent).toEqual(new Map());
  });

  it('saveState resolves false and logs chat.state_save_failed when refused', async () => {
    const t = scripted((channel) => (channel === 'dal:load' ? { ok: true, data: empty } : refused));
    const l = logs();
    const store = await openDalStore(t.client, l.log);
    expect(await store.saveState()).toBe(false);
    expect(l.lines.some((x) => x.event === 'chat.state_save_failed' && x.code === 'E_DB_UNAVAILABLE')).toBe(true);
  });

  it('openDalStore throws when load answers E_DB_UNAVAILABLE', async () => {
    const t = scripted(() => refused);
    const err = await openDalStore(t.client, logs().log).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DalError);
    expect((err as DalError).code).toBe('E_DB_UNAVAILABLE');
  });

});
