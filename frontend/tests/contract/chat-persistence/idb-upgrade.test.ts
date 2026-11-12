import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { Check } from './cases';
import { IDB_UPGRADE_CASES } from './idb-upgrade-cases';

const check: Check = {
  equal: (actual, expected, label) => expect(actual, label).toEqual(expected),
  ok: (value, label) => expect(value, label).toBeTruthy(),
};

describe('indexeddb v1 -> v2 upgrade', () => {
  for (const c of IDB_UPGRADE_CASES) {
    it(c.name, () => c.run(new IDBFactory(), IDBKeyRange, check));
  }
});
