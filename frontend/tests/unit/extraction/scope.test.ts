import { readFileSync, existsSync } from 'node:fs';
import { expect, test } from 'vitest';

test('the standalone builds retain chat and SQLite without workspace or indexer startup', () => {
  const main = readFileSync('src/main/main.ts', 'utf8');
  expect(main).toContain('composeChat');
  expect(main).not.toMatch(/composeWorkspace|composeIndexer|composeDeepLinks|composeUpdates/);
  expect(existsSync('src/db/adapters/sqlite/database.ts')).toBe(true);
  expect(existsSync('scripts/web/server.ts')).toBe(true);
  expect(existsSync('src/chat/adapters/server/frame.ts')).toBe(true);
  const forge = readFileSync('forge.config.ts', 'utf8');
  expect(forge).toContain('src/db/db-worker.ts');
  expect(forge).not.toContain('src/indexer/');
});
