import { execFile } from 'node:child_process';
import { app } from 'electron';
import type { Logger } from '@platform/logger';
import { createObserver, observeFromEnv } from '@shared/observe/event';
import { createHttpSink } from '@shared/observe/sink';
import { createMainPerf } from '../adapters/observe/main-perf';

/**
 * Test harness only, never in a packaged build: with CHAT_OBSERVE=1 the main process samples its own cost (CPU by process kind, memory, macOS GPU) once a
 * second and posts it to the local collector. Without it nothing is built and nothing is fetched. Returns a disposer.
 */
export function composeObserve({ log, device }: { log: Logger; device: () => string | undefined }): { dispose(): void } {
  const on = observeFromEnv(process.env, app.isPackaged);
  if (!on) return { dispose: () => undefined };
  const sink = createHttpSink({ ...(on.url && { url: on.url }), warn: (event, fields) => log.warn(event, fields) });
  const observe = createObserver({
    who: () => ({ device: device() }),
    ...(on.runId && { run_id: on.runId }),
    app_version: app.getVersion(),
    sink: (event) => sink.push(event),
  });
  const perf = createMainPerf({
    observe,
    metrics: () => app.getAppMetrics(),
    platform: process.platform,
    run: (file, args, timeoutMs) => new Promise((resolve, reject) => {
      execFile(file, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    }),
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref(); return t; },
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  });
  perf.start();
  log.info('observe.main_perf_started', { run_id: on.runId ?? null, gpu: process.platform === 'darwin' });
  return { dispose: () => { perf.stop(); void sink.dispose(); } };
}
