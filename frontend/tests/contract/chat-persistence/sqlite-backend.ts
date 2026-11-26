import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../../../src/platform/logger';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { createAttachmentSourceRegistry } from '../../../src/chat/adapters/media/attachment-source-registry';
import { dalAppendPage, dalSaveState } from '../../../src/shared/ipc/dal';
import type { PortClient } from '../../../src/shared/ipc/port-client';
import { openDalLink, type DalLink } from '../../helpers/dal-link';
import type { Backend, Store } from './cases';

export function createSqliteBackend(): Backend {
  const dir = mkdtempSync(join(tmpdir(), 'chat-conformance-'));
  const key = randomBytes(32);
  const sources = createAttachmentSourceRegistry();
  const log = createLogger([]);
  let link: DalLink | undefined;
  let broken = false;
  let files = 0;

  const faulty = (client: PortClient): PortClient => ({
    attach: (port) => client.attach(port),
    detach: () => client.detach(),
    close: () => client.close(),
    call: async (channel, payload, id) => {
      if (broken && (channel.name === dalAppendPage.name || channel.name === dalSaveState.name)) {
        broken = false;
        return { ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'broken by test', retryable: true }, correlationId: id } as never;
      }
      return client.call(channel, payload, id);
    },
  });

  async function connect(): Promise<Store> {
    const current = openDalLink(dir, key);
    link = current;
    const persistence = await openChatPersistence(faulty(current.client), log, sources);
    return {
      ...persistence,
      async readHistory(convId, req) {
        const page = current.databases.at(-1)!.messages('bob', { convId, ...req });
        return {
          hasMore: page.hasMore,
          messages: page.messages.flatMap((m) =>
            m.seq === null ? [] : [{ convId: m.convId, serverId: m.seq, serverMsgId: '', sender: m.sender, body: m.body, ts: m.ts, ...(m.clientMsgId && { clientMsgId: m.clientMsgId }) }],
          ),
        };
      },
    };
  }

  return {
    name: 'sqlite',
    open: connect,
    async reopen() {
      link?.shutdown();
      return connect();
    },
    breakNextWrite() {
      broken = true;
    },
    attachment() {
      const path = join(dir, `att-${++files}.bin`);
      writeFileSync(path, Uint8Array.from([1, 2, 3, 4]));
      return { source: sources.register(path), name: 'a.bin', size: 4, mime: 'application/octet-stream' };
    },
    async sameAttachment(a, b) {
      const pa = sources.resolve(a);
      const pb = sources.resolve(b);
      if (!pa || !pb) return false;
      return Buffer.compare(readFileSync(pa), readFileSync(pb)) === 0;
    },
    async dispose() {
      link?.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
