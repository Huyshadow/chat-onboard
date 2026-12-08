import { installWorkerDom } from '../engines/lottie-web-animation';

// Imported first by lottie-web.worker.ts, for its side effect: modules run in import order, so the document stand-in is in
// place when lottie-web's module checks for `document` (worker bundles are IIFE, which rules out a dynamic import).
installWorkerDom(self as unknown as Record<string, unknown>);
