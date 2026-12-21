// The perf bench's wasm probe (bench-api.ts): the WebAssembly memories of a realm (the page, or an animation worker started with
// BENCH_WORKER_NAME), so window.__bench.wasmBytes() can add them up. Kept apart from bench-api.ts so a worker imports nothing else.

export const BENCH_WORKER_NAME = 'reaction-bench';
export const MEM_CHANNEL = 'reaction-bench-mem';

/** Every WebAssembly.Memory an instance of this realm exported, so its size can be read later. Installed once, bench only. */
export function installWasmProbe(scope: typeof globalThis): () => number {
  const memories = new Set<WebAssembly.Memory>();
  const keep = (instance: WebAssembly.Instance) => {
    for (const v of Object.values(instance.exports)) if (v instanceof WebAssembly.Memory) memories.add(v);
  };
  const wa = scope.WebAssembly;
  const instantiate = wa.instantiate.bind(wa);
  wa.instantiate = (async (...args: Parameters<typeof WebAssembly.instantiate>) => {
    const made = await (instantiate as (...a: unknown[]) => Promise<WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance>)(...args);
    keep('instance' in made ? made.instance : made);
    return made;
  }) as typeof WebAssembly.instantiate;
  if (wa.instantiateStreaming) {
    const streaming = wa.instantiateStreaming.bind(wa);
    wa.instantiateStreaming = async (...args) => {
      const made = await streaming(...args);
      keep(made.instance);
      return made;
    };
  }
  return () => [...memories].reduce((sum, m) => sum + m.buffer.byteLength, 0);
}

/** Inside an animation worker started with BENCH_WORKER_NAME: keeps its wasm memories and answers the page's size question. */
export function startWorkerWasmProbe(): void {
  if ((self as unknown as { name?: string }).name !== BENCH_WORKER_NAME) return;
  const bytes = installWasmProbe(self);
  const channel = new BroadcastChannel(MEM_CHANNEL);
  channel.onmessage = (e: MessageEvent<{ ask?: string }>) => {
    if (typeof e.data?.ask === 'string') channel.postMessage({ answer: e.data.ask, bytes: bytes() });
  };
}
