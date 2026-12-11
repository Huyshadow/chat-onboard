import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../../../src/platform/logger';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { createAttachmentSourceRegistry } from '../../../src/chat/adapters/media/attachment-source-registry';
import { DatabaseSync } from 'node:sqlite';
import { aad } from '../../../src/db/adapters/crypto/aad';
import { open } from '../../../src/db/adapters/crypto/crypto';
import { dalAppendPage, dalApplyReactLog, dalApplyUpdates, dalSaveState, dalWriteBatch } from '../../../src/shared/ipc/dal';
import { rowsOf, type PackedColumns } from '../../../src/db/adapters/sqlite/react-rows';
import type { PortClient } from '../../../src/shared/ipc/port-client';
import { openDalLink, type DalLink } from '../../helpers/dal-link';
import type { Backend, Store } from './cases';

/** The account of the conformance stores (`readHistory` reads as it too). */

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
      if (broken && (channel.name === dalAppendPage.name || channel.name === dalSaveState.name || channel.name === dalApplyUpdates.name || channel.name === dalApplyReactLog.name || channel.name === dalWriteBatch.name)) {
        broken = false;
        return { ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'broken by test', retryable: true }, correlationId: id } as never;
      }
      return client.call(channel, payload, id);
    },
  });

  async function connect(): Promise<Store> {
    const current = openDalLink(dir, key, 'd1');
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
    device: 'd1',
    open: connect,
    async reopen() {
      link?.shutdown();
      return connect();
    },
    async stored(convId) {
      const raw = new DatabaseSync(join(dir, 'chat.db'));
      try {
        const rows = raw.prepare("SELECT conv_id, server_id, server_msg_id, sender, ts, body_enc FROM messages WHERE conv_id = ? AND status = 'sent' ORDER BY server_id").all(convId) as
          { conv_id: number; server_id: number; server_msg_id: string; sender: string; ts: number; body_enc: Uint8Array }[];
        return rows.map((r) => ({ serverId: r.server_id, body: open(key, r.body_enc, aad.message({ convId: r.conv_id, serverId: r.server_id, sender: r.sender, ts: r.ts, serverMsgId: r.server_msg_id })) }));
      } finally { raw.close(); }
    },
    async rows(convId) {
      const raw = new DatabaseSync(join(dir, 'chat.db'));
      try {
        return (raw.prepare('SELECT server_id, client_msg_id, status FROM messages WHERE conv_id = ? ORDER BY server_id IS NULL, server_id, length(client_msg_id), client_msg_id').all(convId) as
          { server_id: number | null; client_msg_id: string; status: string }[]).map((r) => ({ serverId: r.server_id, clientMsgId: r.client_msg_id, status: r.status }));
      } finally { raw.close(); }
    },
    async unread(convId) {
      const raw = new DatabaseSync(join(dir, 'chat.db'));
      try {
        return (raw.prepare('SELECT unread FROM conv_state WHERE conv_id = ?').get(convId) as { unread: number } | undefined)?.unread ?? 0;
      } finally { raw.close(); }
    },
    async reacts(convId, serverId) {
      const raw = new DatabaseSync(join(dir, 'chat.db'));
      try {
        const row = raw.prepare('SELECT reaction_rev FROM messages WHERE conv_id = ? AND server_id = ?').get(convId, serverId) as { reaction_rev: number } | undefined;
        if (!row) return null;
        const packed = raw.prepare('SELECT reacts, reacted_at FROM message_reacts WHERE conv_id = ? AND server_id = ?').get(convId, serverId) as PackedColumns | undefined;
        const rows = rowsOf(packed);
        return { rev: row.reaction_rev, rows: rows.map((r) => ({ userId: r.userId, reactKey: r.reactKey, count: r.count })) };
      } finally { raw.close(); }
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
