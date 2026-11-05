import { trustedWorkerUrl } from '../../../lib/trusted-worker';
import { SearchReply, type SearchHit, type SearchRequest } from '../adapters/cache/cache-schema';
// `?worker&url` instead of `new Worker(new URL(…))`: Vite only bundles the worker for that exact syntax,
// which leaves no place to pass the URL through the Trusted Types policy first.
import searchWorkerUrl from './search.worker.ts?worker&url';

const startSearchWorker = () => new Worker(trustedWorkerUrl(searchWorkerUrl), { type: 'module' });

/** One lazily started worker; only the newest request's answer is delivered (latest-wins, as in note search). */
export function createChatSearch(makeWorker: () => Worker = startSearchWorker) {
  let worker: Worker | null = null;
  let latest = 0;
  const waiting = new Map<number, (hits: SearchHit[] | null) => void>();

  // A dead worker never answers: settle everyone and let the next search start a fresh one.
  const failAll = () => {
    worker?.terminate();
    worker = null;
    for (const resolve of waiting.values()) resolve(null);
    waiting.clear();
  };

  return {
    search(identity: string, query: string): Promise<SearchHit[] | null> {
      if (!worker) {
        try {
          worker = makeWorker();
        } catch {
          // A refused Trusted Types policy or worker URL throws here; search reports "no answer" instead of
          // throwing out of every keystroke's timer.
          return Promise.resolve(null);
        }
        worker.onmessage = (event: MessageEvent<unknown>) => {
          const parsed = SearchReply.safeParse(event.data);
          if (!parsed.success) return;
          const reply = parsed.data;
          const resolve = waiting.get(reply.requestId);
          waiting.delete(reply.requestId);
          resolve?.(reply.requestId === latest && reply.ok ? reply.hits : null);
        };
        worker.onerror = failAll;
        worker.onmessageerror = failAll;
      }
      const requestId = ++latest;
      return new Promise((resolve) => {
        waiting.set(requestId, resolve);
        worker!.postMessage({ requestId, identity, query } satisfies SearchRequest);
      });
    },
    dispose: failAll,
  };
}
