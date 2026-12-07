import { trustedWorkerUrl } from '@renderer/lib/trusted-worker';
import type { RendererOptions } from './renderer';
import { ThorvgWorkerRenderer } from './thorvg-worker-renderer';
// `?worker&url` + Trusted Types, as the ThorVG worker is started (thorvg-worker-renderer.ts).
import lottieWebWorkerUrl from './lottie-web.worker.ts?worker&url';
import rawLottieWorkerUrl from './raw-lottie.worker.ts?worker&url';

// The renderer benchmark's other engines in the worker pool: the same renderer, protocol and player as thorvg-worker, with
// lottie-web's canvas build (lottie-worker) or our own player (raw-worker) drawing. Only a REACTION_BENCH=1 build imports
// this module (bench-renderers.ts), so a shipped build emits neither worker. Neither has a main-thread twin: workers 0 is 1.

const start = (url: string) => () => new Worker(trustedWorkerUrl(url), { type: 'module' });
const poolSize = (opts: RendererOptions) => Math.max(1, opts.workers ?? 2);

export const lottieWorkerRenderer = (opts: RendererOptions) =>
  new ThorvgWorkerRenderer({ ...opts, kind: 'lottie-worker', poolSize: poolSize(opts), makeWorker: start(lottieWebWorkerUrl) });
export const rawWorkerRenderer = (opts: RendererOptions) =>
  new ThorvgWorkerRenderer({ ...opts, kind: 'raw-worker', poolSize: poolSize(opts), makeWorker: start(rawLottieWorkerUrl) });
