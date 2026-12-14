import { describe, expect, it } from 'vitest';
import {
  createPendingReacts,
  PENDING_REACT_TTL_MS,
  pendingReactsKey,
  type PendingOp,
  type PendingReactsStorage,
} from '../../../src/renderer/features/chat/application/reactions/pending-reacts';

const KEY = pendingReactsKey('alice', 'dev-1');
const NOW = 1_800_000_000_000;

function memoryStorage(): PendingReactsStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

// What a browser does when site data is blocked: every access throws (SecurityError / QuotaExceededError).
function blockedStorage(): PendingReactsStorage {
  const fail = () => {
    throw new Error('SecurityError: access denied');
  };
  return { getItem: fail, setItem: fail, removeItem: fail };
}

let nextSeq = 0;
const tap = (id: string, over: Partial<PendingOp> = {}): PendingOp => ({
  clientReactId: id,
  conv: 7,
  serverId: 100,
  emoji: '❤️',
  op: 'add',
  at: NOW,
  seq: ++nextSeq,
  ...over,
});

describe('pending_reacts (Page localStorage)', () => {
  it('uses one key per user and device', () => {
    expect(pendingReactsKey('alice', 'dev-1')).toBe('pending_reacts:alice:dev-1');
    expect(pendingReactsKey('alice', 'dev-2')).not.toBe(pendingReactsKey('alice', 'dev-1'));
    expect(pendingReactsKey('bob', 'dev-1')).not.toBe(pendingReactsKey('alice', 'dev-1'));
  });

  it('keeps tap order and effect across reload', () => {
    const storage = memoryStorage();
    const a = createPendingReacts(storage, KEY);
    a.put(tap('r3', { at: NOW, seq: 1 }));
    a.put(tap('r1', { at: NOW + 1, conv: 8, effect: 'big', seq: 2 }));
    a.put(tap('r2', { at: NOW + 2, op: 'clear', seq: 3 }));
    // A fresh store (the Page after a restart) reads the same order, and the same content, back from localStorage.
    const b = createPendingReacts(storage, KEY);
    expect(b.load(NOW + 10).map((t) => t.clientReactId)).toEqual(['r3', 'r1', 'r2']);
    expect(b.load(NOW + 10)[1]).toEqual(tap('r1', { at: NOW + 1, conv: 8, effect: 'big', seq: 2 }));
    expect(b.load(NOW + 10)[2]).toEqual(tap('r2', { at: NOW + 2, op: 'clear', seq: 3 }));
  });

  it('load orders by seq even when the stored array is not in that order', () => {
    const storage = memoryStorage();
    storage.data.set(KEY, JSON.stringify([tap('b', { seq: 5 }), tap('a', { seq: 2 }), tap('c', { seq: 9 })]));
    expect(createPendingReacts(storage, KEY).load(NOW).map((t) => t.clientReactId)).toEqual(['a', 'b', 'c']);
  });

  it('put of a known id replaces it in place (no duplicate, order kept)', () => {
    const s = createPendingReacts(memoryStorage(), KEY);
    s.put(tap('r1', { seq: 1 }));
    s.put(tap('r2', { seq: 2 }));
    s.put(tap('r1', { serverId: 555, seq: 1 }));
    expect(s.load(NOW).map((t) => [t.clientReactId, t.serverId])).toEqual([
      ['r1', 555],
      ['r2', 100],
    ]);
  });

  it('drops ops older than 1 day', () => {
    const storage = memoryStorage();
    const s = createPendingReacts(storage, KEY);
    s.put(tap('old', { at: NOW - PENDING_REACT_TTL_MS - 1, seq: 1 }));
    s.put(tap('edge', { at: NOW - PENDING_REACT_TTL_MS, seq: 2 }));
    s.put(tap('new', { at: NOW, seq: 3 }));
    expect(s.load(NOW).map((t) => t.clientReactId)).toEqual(['edge', 'new']);
    expect(createPendingReacts(storage, KEY).load(NOW).map((t) => t.clientReactId)).toEqual(['edge', 'new']);
  });

  it('remove drops only the given ids', () => {
    const storage = memoryStorage();
    const s = createPendingReacts(storage, KEY);
    s.put(tap('r1'));
    s.put(tap('r2'));
    s.put(tap('r3'));
    s.remove(['r1', 'r3', 'unknown']);
    expect(createPendingReacts(storage, KEY).load(NOW).map((t) => t.clientReactId)).toEqual(['r2']);
  });

  it('pending works in memory when storage throws', () => {
    const s = createPendingReacts(blockedStorage(), KEY);
    expect(s.load(NOW)).toEqual([]);
    s.put(tap('r1'));
    s.put(tap('r2'));
    s.remove(['r1']);
    expect(s.load(NOW).map((t) => t.clientReactId)).toEqual(['r2']);
    expect(() => s.clear()).not.toThrow();
    expect(s.load(NOW)).toEqual([]);
  });

  it('no localStorage at all (null) → works in memory', () => {
    const s = createPendingReacts(null, KEY);
    s.put(tap('r1'));
    expect(s.load(NOW).map((t) => t.clientReactId)).toEqual(['r1']);
  });

  it('a corrupt or foreign value under the key is ignored, not thrown', () => {
    const storage = memoryStorage();
    storage.data.set(KEY, '{not json');
    expect(createPendingReacts(storage, KEY).load(NOW)).toEqual([]);
    storage.data.set(KEY, JSON.stringify([tap('ok'), { clientReactId: 5 }, null, 'x', tap('bad-op', { op: 'boom' as 'add' })]));
    expect(createPendingReacts(storage, KEY).load(NOW).map((t) => t.clientReactId)).toEqual(['ok']);
  });

  it('a failing write keeps the op in memory', () => {
    const storage = memoryStorage();
    const s = createPendingReacts(
      { getItem: storage.getItem, removeItem: storage.removeItem, setItem: () => { throw new Error('QuotaExceededError'); } },
      KEY,
    );
    s.put(tap('r1'));
    expect(s.load(NOW).map((t) => t.clientReactId)).toEqual(['r1']);
  });

  it('mapMessage fills server_id for ops waiting on a message ACK', () => {
    const storage = memoryStorage();
    const s = createPendingReacts(storage, KEY);
    s.put(tap('f7a', { serverId: null, clientMsgId: 'c-1', seq: 1 }));
    s.put(tap('other', { serverId: null, clientMsgId: 'c-2', seq: 2 }));
    s.put(tap('f7b', { serverId: null, clientMsgId: 'c-1', op: 'clear', seq: 3 }));
    s.mapMessage('c-1', 901);
    const after = createPendingReacts(storage, KEY).load(NOW);
    expect(after.map((t) => [t.clientReactId, t.serverId])).toEqual([
      ['f7a', 901],
      ['other', null],
      ['f7b', 901],
    ]);
  });

  it('logout clears the key', () => {
    const storage = memoryStorage();
    storage.data.set('pending_reacts:bob:dev-9', '[]');
    const s = createPendingReacts(storage, KEY);
    s.put(tap('r1'));
    expect(storage.data.has(KEY)).toBe(true);
    s.clear();
    expect(storage.data.has(KEY)).toBe(false);
    expect(s.load(NOW)).toEqual([]);
    // Only this user's and device's key goes.
    expect(storage.data.has('pending_reacts:bob:dev-9')).toBe(true);
  });
});

describe('pending_reacts: storage problems are logged, not swallowed', () => {
  const observer = () => {
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    return { events, emit: (event: string, fields: Record<string, unknown>) => void events.push({ event, fields }) };
  };

  it('a saved value that is not JSON logs react.pending_corrupt with its size and loads nothing', () => {
    const storage = memoryStorage();
    storage.data.set(KEY, '[{"clientReactId":');
    const observe = observer();
    const store = createPendingReacts(storage, KEY, { observe });
    expect(store.load(NOW)).toEqual([]);
    expect(observe.events).toEqual([{ event: 'react.pending_corrupt', fields: { bytes: 18 } }]);
  });

  it('entries that are not ops are dropped and logged as react.pending_dropped_invalid with how many', () => {
    const storage = memoryStorage();
    storage.data.set(KEY, JSON.stringify([tap('r1'), { clientReactId: 'bad' }, 42]));
    const observe = observer();
    const store = createPendingReacts(storage, KEY, { observe });
    expect(store.load(NOW).map((t) => t.clientReactId)).toEqual(['r1']);
    expect(observe.events).toEqual([{ event: 'react.pending_dropped_invalid', fields: { dropped: 2 } }]);
  });

  it('a save that throws logs react.pending_save_failed; the ops stay in memory', () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    };
    const observe = observer();
    const store = createPendingReacts(storage, KEY, { observe });
    const op = tap('r1');
    store.put(op);
    expect(observe.events).toEqual([
      { event: 'react.pending_save_failed', fields: { ops: 1, bytes: JSON.stringify([op]).length, error: 'QuotaExceededError' } },
    ]);
    expect(store.load(NOW).map((t) => t.clientReactId)).toEqual(['r1']);
  });
});
