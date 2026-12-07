import { createLottiePlayer } from './lottie-player';
import { installWorkerDom, lottieWebAnimation, type LottieWebCanvasLib } from './lottie-web-animation';

// lottie-worker (renderer benchmark): the animation worker's player with lottie-web's light canvas build as the engine,
// started by ThorvgWorkerRenderer like the ThorVG worker. lottie-web checks for `document` when its module runs, so the
// stand-in goes in first and the build is imported after it; messages wait for it in arrival order.

installWorkerDom(self as unknown as Record<string, unknown>);
const lib = import('lottie-web/build/player/lottie_light_canvas').then((m) => m.default as unknown as LottieWebCanvasLib);

let player: ReturnType<typeof createLottiePlayer> | null = null;
const ready = lib.then((made) => {
  player = createLottiePlayer({
    create: (config) => lottieWebAnimation(made, config),
    fetch: (src) => fetch(src),
    post: (reply, transfer) => self.postMessage(reply, { transfer: transfer ?? [] }),
    now: () => performance.now(),
  });
});

self.onmessage = (event: MessageEvent<unknown>) => {
  if (player) player.handle(event.data);
  else void ready.then(() => player?.handle(event.data));
};
