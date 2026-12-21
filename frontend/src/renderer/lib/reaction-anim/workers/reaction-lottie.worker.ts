// First: on a bench page's worker (named BENCH_WORKER_NAME) the wasm probe must wrap WebAssembly before DotLottie loads its wasm.
import './bench-wasm-probe';
import { DotLottie } from '@lottiefiles/dotlottie-web';
// The ThorVG wasm ships as our own same-origin asset: the CSP (connect-src 'self') would block the CDN that
// dotlottie-web falls back to. `no-inline` keeps it a file even if the inline limit ever grows.
import wasmUrl from '@lottiefiles/dotlottie-web/dotlottie-player.wasm?url&no-inline';
import { createLottiePlayer } from './lottie-player';
import { cachePartReader, globalCaches } from './part-reader';
import type { StillMsg, WorkerReply } from '../core/protocol';

// A module worker started by ThorvgWorkerRenderer (`?worker&url` + Trusted Types, like the search worker).
// Plain `DotLottie`, not `DotLottieWorker`: that one builds a blob: worker and fetches wasm from a CDN.

DotLottie.setWasmUrl(wasmUrl);
// Fetch and compile the wasm as the worker starts (the renderer's warm(), before the first picker opens), not inside the first play:
// over a tunnel its ~0.5 MB took 1-5 s, and the bar's opening plays waited for it.
void DotLottie.preload().catch(() => undefined);

const player = createLottiePlayer({
  create: (config) => new DotLottie(config),
  fetch: (src) => fetch(src),
  readPart: cachePartReader(globalCaches()),
  post: (reply, transfer) => self.postMessage(reply, { transfer: transfer ?? [] }),
  now: () => performance.now(),
  raf: (callback) => self.requestAnimationFrame(callback),
  cancelRaf: (handle) => self.cancelAnimationFrame(handle),
});

const STILL_SIZE = 256;

function renderStill({ data, id }: StillMsg): void {
  const canvas = new OffscreenCanvas(STILL_SIZE, STILL_SIZE);
  let animation: DotLottie | undefined;
  let settled = false;

  const reply = (result: WorkerReply) => {
    if (settled) return;
    settled = true;
    try {
      animation?.destroy();
    } finally {
      self.postMessage(result);
    }
  };
  const fail = () => reply({ type: 'failed', id, reason: 'still-render' });

  try {
    const lottie = new DotLottie({
      canvas, data, autoplay: false, loop: false,
      renderConfig: { autoResize: false, freezeOnOffscreen: false, devicePixelRatio: 1 },
    });
    animation = lottie;
    const draw = async () => {
      try {
        lottie.setFrame(0);
        const png = await canvas.convertToBlob({ type: 'image/png' });
        reply({ type: 'still', id, png });
      } catch {
        fail();
      }
    };
    lottie.addEventListener('loadError', fail);
    lottie.addEventListener('renderError', fail);
    if (lottie.isLoaded) void draw();
    else lottie.addEventListener('load', () => { void draw(); });
  } catch {
    fail();
  }
}

self.onmessage = (event: MessageEvent<unknown>) => {
  const msg = event.data as StillMsg | null;
  if (msg?.type === 'still' && typeof msg.data === 'string') renderStill(msg);
  else player.handle(event.data);
};
