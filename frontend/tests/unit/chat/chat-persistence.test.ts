import { describe, expect, it } from 'vitest';
import { createPersistenceCoordinator, type AppendResult, type ChatPersistence, type PersistenceSnapshot } from '../../../src/chat/application/persistence';

const empty: PersistenceSnapshot = { convs: new Map(), outbox: new Map(), ids: { last: 0, recent: new Map() } };

describe('chat persistence coordinator', () => {
  it('does not let a later batch claim a cursor over an earlier failed message', async () => {
    let failFirst!: (result: AppendResult) => void;
    const first = new Promise<AppendResult>((resolve) => { failFirst = resolve; });
    let calls = 0;
    const proposed: number[] = [];
    const port: ChatPersistence = {
      load: async () => empty,
      append: async (batch) => {
        calls += 1;
        proposed.push(batch.proposed.cursor);
        if (calls === 1) return first;
        return { batchId: batch.batchId, generation: batch.generation, observedConversationRevision: batch.observedConversationRevision, ok: true, committed: batch.proposed };
      },
      save: async () => ({ ok: true }),
      flush: async () => undefined,
    };
    const snapshot = (): PersistenceSnapshot => ({ ...empty, convs: new Map([[1, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() }]]) });
    const state = snapshot();
    const recovered: number[] = [];
    const persistence = createPersistenceCoordinator({ persistence: port, initial: snapshot(), capture: () => state, recover: (_id, cursor) => recovered.push(cursor) });
    state.convs.get(1)!.cursor = 1;
    persistence.appendMessage({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'a', body: '', ts: 1 });
    await Promise.resolve();
    state.convs.get(1)!.cursor = 2;
    persistence.appendMessage({ convId: 1, serverId: 2, serverMsgId: 's2', sender: 'a', body: '', ts: 2 });
    failFirst({ batchId: 1, generation: 1, observedConversationRevision: 1, ok: false });
    expect(await persistence.flush()).toBe(false);
    expect(proposed).toEqual([1, 0]);
    expect(recovered).toEqual([0]);
  });

  it('allows a successful replay of the failed sequence to clear the durability barrier', async () => {
    let failFirst!: (result: AppendResult) => void;
    const first = new Promise<AppendResult>((resolve) => { failFirst = resolve; });
    let calls = 0;
    const port: ChatPersistence = {
      load: async () => empty,
      append: async (batch) => {
        calls += 1;
        if (calls === 1) return first;
        return { ...batch, ok: true, committed: { ...batch.proposed } };
      },
      save: async () => ({ ok: true }),
      flush: async () => undefined,
    };
    const snapshot = (): PersistenceSnapshot => ({ ...empty, convs: new Map([[1, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() }]]) });
    const state = snapshot();
    const persistence = createPersistenceCoordinator({ persistence: port, initial: snapshot(), capture: () => state, recover: () => undefined });
    persistence.appendMessage({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'a', body: '', ts: 1 });
    await Promise.resolve();
    failFirst({ batchId: 1, generation: 1, observedConversationRevision: 1, ok: false });
    await Promise.resolve();
    persistence.appendMessage({ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'a', body: '', ts: 1 });
    state.convs.get(1)!.cursor = 1;
    expect(await persistence.flush()).toBe(true);
  });

  it('never reports durability from a retired session flush', async () => {
    const port: ChatPersistence = { load: async () => empty, append: async (batch) => ({ ...batch, ok: true, committed: batch.proposed }), save: async () => ({ ok: true }), flush: async () => undefined };
    const persistence = createPersistenceCoordinator({ persistence: port, initial: empty, capture: () => empty, recover: () => undefined });
    persistence.invalidate();
    expect(await persistence.flush()).toBe(false);
  });
});
