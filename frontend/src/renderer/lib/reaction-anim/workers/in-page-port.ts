import type { WorkerReply, WorkerRequest } from '../core/protocol';
import { createLottiePlayer, type LottieAnimation, type LottieConfig, type LottiePlayerDeps } from './lottie-player';
import { cachePartReader, globalCaches } from './part-reader';

// thorvg-main (renderer benchmark): the animation worker's own player, run on the page's main thread behind the same
// message interface, so ThorvgWorkerRenderer drives it unchanged and the only difference measured is where ThorVG runs.

/** What ThorvgWorkerRenderer needs of a worker: a real `Worker`, or this in-page stand-in. */
export interface WorkerPort {
  postMessage(msg: WorkerRequest, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<unknown>) => void) | null;
  onerror: ((e: ErrorEvent) => unknown) | null;
  onmessageerror: ((e: MessageEvent) => unknown) | null;
  terminate(): void;
}

/** The engine and fetch: raw-main passes the raw player, a test a fake; the default loads dotlottie-web (same-origin wasm, as the worker does). */
export interface InPagePortDeps {
  create?: (config: LottieConfig) => LottieAnimation;
  fetch?: LottiePlayerDeps['fetch'];
  /** The harness (RendererOptions.harness): send each frame's time in `ended.frame_times`. */
  recordFrames?: boolean;
}

type Create = (config: LottieConfig) => LottieAnimation;

// dotlottie-web is loaded on the first in-page play, so a page using the worker renderer never pulls it into the main bundle.
let loading: Promise<Create> | null = null;
const loadDotLottie = (): Promise<Create> => (loading ??= Promise.all([
  import('@lottiefiles/dotlottie-web'),
  import('@lottiefiles/dotlottie-web/dotlottie-player.wasm?url&no-inline'),
]).then(([{ DotLottie }, { default: wasmUrl }]) => {
  DotLottie.setWasmUrl(wasmUrl);
  return (config) => new DotLottie(config) as unknown as LottieAnimation;
}));

export function createInPagePort(deps: InPagePortDeps = {}): WorkerPort {
  let create: Create | null = deps.create ?? null;
  let terminated = false;
  const queued: unknown[] = [];
  const port: WorkerPort = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(msg) {
      if (terminated) return;
      if (create) player.handle(msg);
      else queued.push(msg);
    },
    terminate() {
      terminated = true;
    },
  };
  // Replies arrive asynchronously, as a worker's would, so the renderer's bookkeeping runs in the same order.
  const post = (reply: WorkerReply) => queueMicrotask(() => { if (!terminated) port.onmessage?.({ data: reply } as MessageEvent<unknown>); });
  const player = createLottiePlayer({
    create: (config) => (create as Create)(config),
    fetch: deps.fetch ?? ((src) => fetch(src)),
    readPart: cachePartReader(globalCaches()),
    post,
    now: () => performance.now(),
    // A loaded clip's own canvas: a detached page canvas, which every page has (the plays copy from it).
    offscreen: (width, height) => Object.assign(document.createElement('canvas'), { width, height }) as unknown as OffscreenCanvas,
    recordFrames: deps.recordFrames ?? false,
  });
  if (!create) {
    loadDotLottie().then((made) => {
      create = made;
      for (const msg of queued.splice(0)) player.handle(msg);
    }, () => {
      if (!terminated) port.onerror?.(new ErrorEvent('error', { message: 'dotlottie-web failed to load' }));
    });
  }
  return port;
}
