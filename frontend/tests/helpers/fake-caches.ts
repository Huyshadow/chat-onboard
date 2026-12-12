// An in-memory Cache Storage (the parts of it the react part cache uses): each cache keeps a response's bytes and headers by
// request URL, and every match answers a fresh Response, like the browser's.

interface Kept { body: ArrayBuffer; headers: [string, string][] }

export interface FakeCaches {
  caches: CacheStorage;
  /** The names of the caches opened so far. */
  names(): string[];
  /** The URLs kept in one cache. */
  keys(name: string): string[];
}

export function fakeCaches(): FakeCaches {
  const all = new Map<string, Map<string, Kept>>();
  const urlOf = (req: RequestInfo | URL): string => (typeof req === 'string' ? req : req instanceof URL ? req.href : req.url);
  const open = async (name: string): Promise<Cache> => {
    let kept = all.get(name);
    if (!kept) all.set(name, (kept = new Map()));
    const store = kept;
    return {
      async match(req: RequestInfo | URL) {
        const hit = store.get(urlOf(req));
        return hit ? new Response(hit.body.slice(0), { headers: hit.headers }) : undefined;
      },
      async put(req: RequestInfo | URL, res: Response) {
        store.set(urlOf(req), { body: await res.arrayBuffer(), headers: [...res.headers] });
      },
      async delete(req: RequestInfo | URL) {
        return store.delete(urlOf(req));
      },
    } as unknown as Cache;
  };
  return {
    caches: { open } as unknown as CacheStorage,
    names: () => [...all.keys()],
    keys: (name) => [...(all.get(name)?.keys() ?? [])],
  };
}
