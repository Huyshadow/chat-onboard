import { describe, expect, it } from 'vitest';
import { CASES, type Check } from './cases';
import { createSqliteBackend } from './sqlite-backend';

const check: Check = {
  equal: (actual, expected, label) => expect(actual, label).toEqual(expected),
  ok: (value, label) => expect(value, label).toBeTruthy(),
};

describe('sqlite', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const backend = createSqliteBackend();
      try {
        await c.run(backend, check);
      } finally {
        await backend.dispose();
      }
    });
  }
});
