import { createLottiePlayer } from './lottie-player';
import { cachePartReader, globalCaches } from './part-reader';
import { RawLottie } from '../engines/raw-lottie';

// raw-worker (renderer benchmark): the animation worker's player with our own Lottie player (raw-lottie.ts) as the engine,
// started by ThorvgWorkerRenderer like the ThorVG worker. No wasm, no library: JSON in, Canvas 2D calls out.

const player = createLottiePlayer({
  create: (config) => new RawLottie(config),
  fetch: (src) => fetch(src),
  readPart: cachePartReader(globalCaches()),
  post: (reply, transfer) => self.postMessage(reply, { transfer: transfer ?? [] }),
  now: () => performance.now(),
  raf: (callback) => self.requestAnimationFrame(callback),
  cancelRaf: (handle) => self.cancelAnimationFrame(handle),
});

self.onmessage = (event: MessageEvent<unknown>) => player.handle(event.data);
