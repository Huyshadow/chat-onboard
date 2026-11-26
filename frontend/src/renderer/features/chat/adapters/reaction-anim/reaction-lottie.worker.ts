import { DotLottie } from '@lottiefiles/dotlottie-web';
// The ThorVG wasm ships as our own same-origin asset: the CSP (connect-src 'self') would block the CDN that
// dotlottie-web falls back to. `no-inline` keeps it a file even if the inline limit ever grows.
import wasmUrl from '@lottiefiles/dotlottie-web/dotlottie-player.wasm?url&no-inline';
import { createLottiePlayer } from './lottie-player';

// A module worker started by ThorvgWorkerRenderer (`?worker&url` + Trusted Types, like the search worker).
// Plain `DotLottie`, not `DotLottieWorker`: that one builds a blob: worker and fetches wasm from a CDN.

DotLottie.setWasmUrl(wasmUrl);

const player = createLottiePlayer({
  create: (config) => new DotLottie(config),
  fetch: (src) => fetch(src),
  post: (reply) => self.postMessage(reply),
  now: () => performance.now(),
});

self.onmessage = (event: MessageEvent<unknown>) => player.handle(event.data);
