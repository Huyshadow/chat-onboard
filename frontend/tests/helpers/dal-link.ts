import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChatDatabase, type ChatDatabase } from '../../src/db/adapters/sqlite/database';
import { createDbRuntime } from '../../src/db/runtime';
import { createLogger } from '../../src/platform/logger';
import type { DalPortEnd } from '../../src/chat/runtime';
import type { ServedPort } from '../../src/platform/port-router';
import { createPortClient, type PortClient } from '../../src/shared/ipc/port-client';

export interface DalPort {
  end: DalPortEnd;
  /** The DB process dies: nothing posted afterwards is answered, and the close event fires. */
  kill(): void;
  closed(): boolean;
}

export interface DalLink {
  /** A fresh chat-role port to the same database, for a runtime that builds its own client. */
  openPort(role?: 'chat' | 'window' | 'migrate'): DalPort;
  client: PortClient;
  dir: string;
  databases: ChatDatabase[];
  shutdown(): void;
  close(): void;
}

/** A dal port client wired straight to a real DB runtime over an encrypted temp-file database. */
export function openDalLink(dir = mkdtempSync(join(tmpdir(), 'deskflow-dal-')), key = randomBytes(32), device?: string): DalLink {
  const databases: ChatDatabase[] = [];
  const log = createLogger([]);
  const runtime = createDbRuntime({
    post: () => undefined,
    log,
    openDatabase: (opts) => {
      const db = openChatDatabase(opts);
      databases.push(db);
      return db;
    },
  });
  runtime.handle({ type: 'open', file: join(dir, 'chat.db'), key: key.toString('base64'), user: 'bob', ...(device !== undefined && { device }) });

  function openPort(role: 'chat' | 'window' | 'migrate' = 'chat'): DalPort {
    let toClient: (event: { data: unknown }) => void = () => undefined;
    let toServer: (raw: unknown) => void = () => undefined;
    let dead = false;
    let closed = false;
    let onClose: () => void = () => undefined;
    const served: ServedPort = {
      post: (m) => queueMicrotask(() => !dead && toClient({ data: m })),
      onMessage: (l) => (toServer = l),
      onClose: () => undefined,
      close: () => undefined,
    };
    const end: DalPortEnd = {
      postMessage: (m) => queueMicrotask(() => !dead && toServer(m)),
      addEventListener: (_type, l) => (toClient = l),
      start: () => undefined,
      close: () => void (closed = true),
      onClose: (l) => void (onClose = l),
    };
    runtime.handle({ type: 'port', role, portId: randomUUID(), peerId: 1 }, [served]);
    return {
      end,
      kill: () => {
        dead = true;
        onClose();
      },
      closed: () => closed,
    };
  }

  const { end } = openPort();
  const client = createPortClient({ requestPort: async () => true, unavailable: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' } });
  client.attach(end);
  return {
    openPort,
    client,
    dir,
    databases,
    shutdown() {
      client.detach();
      runtime.handle({ type: 'close' });
    },
    close() {
      this.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
