import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { createPortLogger } from '@platform/port-logger';
import { searchMessages } from './adapters/sqlite/message-search';
import { listConversations, listMessages } from './adapters/sqlite/queries';
import type { ReadReply, ReadRequest, ReadWorkerData } from './read-client';

const port = parentPort;
if (!port) throw new Error('Database reader needs a parent port');
const { file, key, user } = workerData as ReadWorkerData;
const post = (reply: ReadReply) => port.postMessage(reply);
const log = createPortLogger(post);
const db = new DatabaseSync(file, { readOnly: true });
const context = { db, key: Buffer.from(key), log };
const searches = new Map<number, AbortController>();

async function handle(request: ReadRequest) {
  const { id } = request;
  if ('cancel' in request) {
    searches.get(id)?.abort();
    return;
  }
  try {
    const { query } = request;
    if (query.kind === 'conversations') post({ type: 'result', id, data: listConversations(context, user) });
    else if (query.kind === 'messages') post({ type: 'result', id, data: listMessages(context, user, query.req) });
    else {
      const abort = new AbortController();
      searches.set(id, abort);
      const data = await searchMessages(context, query.query, abort.signal);
      post({ type: 'result', id, data });
    }
  } catch (err) {
    if (!searches.get(id)?.signal.aborted) log.warn('db.read_failed', { err });
    post({ type: 'failed', id });
  } finally {
    searches.delete(id);
  }
}

port.on('message', (request: ReadRequest) => { void handle(request); });
