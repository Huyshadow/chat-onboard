// Side-effect module, imported first by the animation worker: starts the perf bench's wasm probe when this worker is a bench
// page's (bench/wasm-probe.ts). ES modules run in import order, so this runs before DotLottie.preload().
import { startWorkerWasmProbe } from '../bench/wasm-probe';

startWorkerWasmProbe();
