import { describe, expect, it } from 'vitest';
import { createPersistenceCoordinator, type ChatPersistence, type PersistenceSnapshot, type AppendBatch } from '../../../src/chat/application/persistence';

const initial = (): PersistenceSnapshot => ({ convs: new Map([[1, { cursor: 2, lastSeq: 2, readSeq: 0, above: new Set() }]]), outbox: new Map(), ids: { last: 0, recent: new Map() } });

describe('application persistence recovery', () => {
  it('keeps a confirmed hash in later saves until the engine publishes it', async () => {
    const state = initial();
    state.outbox.set('1', { clientMsgId: '1', convId: 1, body: '', ts: 1, state: 'uploading', attachment: { source: 'token', name: 'a', size: 1, mime: 'image/png' } });
    const saved: PersistenceSnapshot[] = [];
    const port: ChatPersistence = { load: async () => initial(), append: async (batch) => ({ ...batch, ok: true, committed: batch.proposed }), save: async (snapshot) => { saved.push(snapshot); return { ok: true }; }, flush: async () => undefined };
    const coordinator = createPersistenceCoordinator({ persistence: port, initial: initial(), capture: () => state, recover: () => undefined });
    await coordinator.saveState({ clientMsgId: '1', sha256: 'hash' });
    await coordinator.saveState();
    expect(saved[1]?.outbox.get('1')?.attachment?.sha256).toBe('hash');
  });
  it('recovers to the durable watermark even when newer inbound state has arrived', async () => {
    const state = initial();
    let finish!: (value: { ok: false }) => void;
    const gate = new Promise<{ ok: false }>((resolve) => { finish = resolve; });
    const batches: AppendBatch[] = [];
    const port: ChatPersistence = { load: async () => initial(), append: async (batch) => { batches.push(batch); return { ...batch, ...await gate }; }, save: async () => ({ ok: true }), flush: async () => undefined };
    const coordinator = createPersistenceCoordinator({ persistence: port, initial: initial(), capture: () => state, recover: (id, cursor) => { state.convs.get(id)!.cursor = cursor; state.convs.get(id)!.above.clear(); } });
    coordinator.appendMessage({ convId: 1, serverId: 3, serverMsgId: 's3', sender: 'a', body: 'b', ts: 3 });
    state.convs.get(1)!.cursor = 3;
    await Promise.resolve();
    state.convs.get(1)!.cursor = 4;
    finish({ ok: false });
    expect(await coordinator.flush()).toBe(false);
    expect(state.convs.get(1)!.cursor).toBe(2);
    expect(batches[0]?.proposed.cursor).toBe(3);
  });

  it('projects successful append metadata into an already captured older save', async () => {
    const state = initial();
    const saved: PersistenceSnapshot[] = [];
    const port: ChatPersistence = { load: async () => initial(), append: async (batch) => ({ ...batch, ok: true, committed: { ...batch.proposed } }), save: async (snapshot) => { saved.push(snapshot); return { ok: true }; }, flush: async () => undefined };
    const coordinator = createPersistenceCoordinator({ persistence: port, initial: initial(), capture: () => state, recover: () => undefined });
    coordinator.appendMessage({ convId: 1, serverId: 3, serverMsgId: 's3', sender: 'a', body: 'b', ts: 3 });
    state.convs.get(1)!.cursor = 3;
    await Promise.resolve();
    state.convs.get(1)!.cursor = 2;
    expect(await coordinator.saveState()).toBe(true);
    expect(saved[0]?.convs.get(1)?.cursor).toBe(3);
  });
});
