import { describe, expect, it } from 'vitest';
import { createPersistenceCoordinator, type ChatPersistence, type PersistenceSnapshot } from '../../../src/chat/application/engine/persistence';

const initial = (): PersistenceSnapshot => ({ convs: new Map([[1, { cursor: 2, lastSeq: 2, readSeq: 0 }]]), outbox: new Map(), ids: { last: 0, recent: new Map() } });

describe('application persistence recovery', () => {
  it('keeps a confirmed hash in later saves until the engine publishes it', async () => {
    const state = initial();
    state.outbox.set('1', { clientMsgId: '1', convId: 1, body: '', ts: 1, state: 'uploading', attachment: { source: 'token', name: 'a', size: 1, mime: 'image/png' } });
    const saved: PersistenceSnapshot[] = [];
    const port: ChatPersistence = { load: async () => initial(), append: async (batch) => ({ ...batch, ok: true, committed: batch.proposed }), save: async (snapshot) => { saved.push(snapshot); return { ok: true }; }, flush: async () => undefined };
    const coordinator = createPersistenceCoordinator({ persistence: port, capture: () => state });
    await coordinator.saveState({ clientMsgId: '1', sha256: 'hash' });
    await coordinator.saveState();
    expect(saved[1]?.outbox.get('1')?.attachment?.sha256).toBe('hash');
  });
});
