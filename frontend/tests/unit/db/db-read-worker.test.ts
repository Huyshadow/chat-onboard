import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { openChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { openReadClient } from '../../../src/db/read-client';
import { createLogger } from '../../../src/platform/logger';
import { sourceAliases } from '../../../vite.paths.config';

it('returns the committed view from the read worker while a writer holds BEGIN IMMEDIATE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-db-reader-'));
  const file = join(dir, 'chat.db');
  const key = randomBytes(32);
  const log = createLogger([]);
  const account = { userId: 'alice', deviceId: 'd1' };
  const db = openChatDatabase({ file, key, log, account });
  const control = new DatabaseSync(file);
  let reader: ReturnType<typeof openReadClient> | undefined;
  try {
    // Bundle the production worker with the same aliases and Node built-ins as the Forge entry.
    await build({
      configFile: false, logLevel: 'silent', resolve: { alias: sourceAliases },
      build: {
        target: 'node22', outDir: dir, emptyOutDir: false,
        lib: { entry: resolve('src/db/read-worker.ts'), formats: ['cjs'], fileName: () => 'read-worker.cjs' },
        rollupOptions: { external: [/^node:/] },
      },
    });
    db.appendPage({
      convId: 1, messages: [{ convId: 1, serverId: 1, serverMsgId: 's1', sender: 'bob', body: 'committed', ts: 1 }],
      meta: { convId: 1, cursor: 1, lastSeq: 1, readSeq: 0 },
    });
    control.exec('BEGIN IMMEDIATE; DELETE FROM messages;');
    reader = openReadClient(join(dir, 'read-worker.cjs'), { file, key, user: account.userId, log });
    const reply = await reader.messages(account.userId, { convId: 1, limit: 20 });
    expect(reply.messages).toEqual([expect.objectContaining({ seq: 1, body: 'committed' })]);
    expect((await reader.search('committed', AbortSignal.timeout(2_000))).hits).toHaveLength(1);
    control.exec('ROLLBACK');
  } finally {
    await reader?.close();
    control.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
