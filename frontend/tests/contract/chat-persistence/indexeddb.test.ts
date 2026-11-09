import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { CASES, type Check } from './cases';
import { createIndexedDbBackend } from './indexeddb-backend';

const check: Check = {
  equal: (actual, expected, label) => expect(actual, label).toEqual(expected),
  ok: (value, label) => expect(value, label).toBeTruthy(),
};

describe('indexeddb', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const backend = createIndexedDbBackend({ idb: new IDBFactory(), keyRange: IDBKeyRange });
      try {
        await c.run(backend, check);
      } finally {
        await backend.dispose();
      }
    });
  }
});
