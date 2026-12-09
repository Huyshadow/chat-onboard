import { describe, expect, it } from 'vitest';
import { createPersistenceCoordinator, type ChatPersistence, type PersistenceSnapshot } from '../../../src/chat/application/engine/persistence';

const empty: PersistenceSnapshot = { convs: new Map(), outbox: new Map(), ids: { last: 0, recent: new Map() } };

describe('chat persistence coordinator', () => {
  it('never reports durability from a retired session flush', async () => {
    const port: ChatPersistence = { load: async () => empty, append: async (batch) => ({ ...batch, ok: true, committed: batch.proposed }), save: async () => ({ ok: true }), flush: async () => undefined };
    const persistence = createPersistenceCoordinator({ persistence: port, capture: () => empty });
    persistence.invalidate();
    expect(await persistence.flush()).toBe(false);
  });
});
