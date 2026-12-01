import { Worker } from 'node:worker_threads';
import type { Logger } from '@platform/logger';
import type { PortLogMessage } from '@platform/port-logger';
import type { ChatDatabase } from './adapters/sqlite/database';

export interface ReadWorkerData {
  file: string;
  key: Uint8Array;
  user: string;
}

export type ReadQuery =
  | { kind: 'conversations' }
  | { kind: 'messages'; req: Parameters<ChatDatabase['messages']>[1] }
  | { kind: 'search'; query: string };

export type ReadRequest = { id: number; query: ReadQuery } | { id: number; cancel: true };
export type ReadReply = PortLogMessage | { type: 'result'; id: number; data: unknown } | { type: 'failed'; id: number };

type ReadMethod<Name extends 'conversations' | 'messages' | 'search'> = ChatDatabase[Name];
export type DbReader = {
  [Name in 'conversations' | 'messages' | 'search']:
    (...args: Parameters<ReadMethod<Name>>) => Awaited<ReturnType<ReadMethod<Name>>> | Promise<Awaited<ReturnType<ReadMethod<Name>>>>;
};

type ReadClient = {
  [Name in keyof DbReader]: (...args: Parameters<DbReader[Name]>) => Promise<Awaited<ReturnType<DbReader[Name]>>>;
} & { close(): Promise<void> };

export function openReadClient(entry: string, { log, ...data }: ReadWorkerData & { log: Logger }): ReadClient {
  const worker = new Worker(entry, { workerData: data });
  let unavailable: Error | undefined;
  let nextId = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();

  function fail(error: Error) {
    unavailable = error;
    for (const call of pending.values()) call.reject(error);
  }

  worker.on('error', (err) => {
    log.warn('db.reader_failed', { err });
    fail(err);
  });
  worker.on('exit', () => fail(new Error('Database reader closed')));
  worker.on('message', (reply: ReadReply) => {
    if (reply.type === 'log') {
      log[reply.level](reply.event, reply.fields);
      return;
    }
    const call = pending.get(reply.id);
    if (reply.type === 'result') call?.resolve(reply.data);
    else call?.reject(new Error('Database read failed'));
  });

  async function request<T>(query: ReadQuery, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (unavailable) throw unavailable;
    const id = ++nextId;
    const canceled = () => {
      pending.get(id)?.reject(signal?.reason);
      if (!unavailable) worker.postMessage({ id, cancel: true } satisfies ReadRequest);
    };
    signal?.addEventListener('abort', canceled, { once: true });
    try {
      return await new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: (value) => resolve(value as T), reject });
        worker.postMessage({ id, query } satisfies ReadRequest);
      });
    } finally {
      signal?.removeEventListener('abort', canceled);
      pending.delete(id);
    }
  }

  return {
    conversations: () => request({ kind: 'conversations' }),
    messages: (_user, req) => request({ kind: 'messages', req }),
    search: (query, signal) => request({ kind: 'search', query }, signal),
    async close() {
      fail(new Error('Database reader closed'));
      await worker.terminate();
    },
  };
}
