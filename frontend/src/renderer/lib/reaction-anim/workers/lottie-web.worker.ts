import './worker-dom';
import lottie from 'lottie-web/build/player/lottie_light_canvas';
import { createLottiePlayer } from './lottie-player';
import { cachePartReader, globalCaches } from './part-reader';
import { lottieWebAnimation, type LottieWebCanvasLib } from '../engines/lottie-web-animation';

// lottie-worker (renderer benchmark): the animation worker's player with lottie-web's light canvas build as the engine,
// started by ThorvgWorkerRenderer like the ThorVG worker. `./worker-dom` must stay the first import (see there).

const lib = lottie as unknown as LottieWebCanvasLib;
const player = createLottiePlayer({
  create: (config) => lottieWebAnimation(lib, config),
  fetch: (src) => fetch(src),
  readPart: cachePartReader(globalCaches()),
  post: (reply, transfer) => self.postMessage(reply, { transfer: transfer ?? [] }),
  now: () => performance.now(),
  raf: (callback) => self.requestAnimationFrame(callback),
  cancelRaf: (handle) => self.cancelAnimationFrame(handle),
});

self.onmessage = (event: MessageEvent<unknown>) => player.handle(event.data);
