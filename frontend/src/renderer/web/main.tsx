import '../styles.css';
import { createRoot } from 'react-dom/client';
import { WebChat } from './WebChat';
import { WorkerGate } from './tab/WorkerGate';
import { createPageProbe } from '../observe/probe';
import { createWebPartSource } from '../features/chat/adapters/web/web-part-source';
import { createPageServices, PageServicesProvider } from '../features/chat/presentation/shared/page-services';
import { createBrowserChatAccess } from '../features/chat/adapters/web/chat-access';
import { createWebAuthApi } from '../features/chat/adapters/web/auth-api';
import { createWebDirectory } from '../features/chat/adapters/web/directory-api';
import { createWorkerChatApi } from '../features/chat/adapters/web/worker-api';
import { createRespawningWorker } from '../features/chat/adapters/web/respawning-worker';
import { withOfflineTitles } from '../features/chat/application/directory/offline-directory';
import { ReactionRendererFactory } from '../lib/reaction-anim/core/renderer-factory';
import { browserPower } from '../lib/reaction-anim/browser-power';
import { startPagePower } from '../lib/reaction-anim/page-power';
import { loadBenchRenderers } from '../lib/reaction-anim/bench/register-renderers';
import { installPageBench } from '../lib/reaction-anim/bench/bench-api';
import { pageRenderer } from '../lib/reaction-anim/page-wiring';
import { ReactionFactoryContext } from '../features/chat/presentation/reactions/renderer-context';
import { DEFAULT_REACTION_CONFIG, reactionConfigOf } from '@shared/reaction-config';

// Started without a top-level await: the bench renderers chunk imports from this entry chunk, so awaiting its import at
// the top level would wait on this module's own evaluation and the page would never render.
async function start(): Promise<void> {
  // REACTION_* from the web server (frontend/.env), before anything can make the page's reaction renderer. A failed fetch
  // keeps the default; the chat worker fetches /api/config itself for the servers.
  let reactionConfig = DEFAULT_REACTION_CONFIG;
  try {
    const config = await (await fetch('/api/config', { cache: 'no-store' })).json() as { reaction?: unknown };
    reactionConfig = reactionConfigOf(config.reaction);
  } catch {
    // default config
  }
  // The load/bench harness flag: main-thread renderers then record each frame's time.
  const reactions = new ReactionRendererFactory(reactionConfig, { harness: window.__REACTION_LOAD_E2E__ === true });
  await loadBenchRenderers(reactions);

  // The reaction animation load seam (spec 5.7): only a page the load e2e opened carries the flag.
  if (window.__REACTION_LOAD_E2E__) {
    void import('../lib/reaction-anim/bench/load-bench').then(({ startReactionLoadBench }) => startReactionLoadBench(reactions));
  }

  const root = createRoot(document.getElementById('root')!);
  // A Worker that dies is replaced after 1, 2, 5 s (v1/2 Task 9); its lock goes with it, and the new engine recovers.
  const worker = createRespawningWorker(() => new Worker(new URL('../../chat/web/chat.worker.ts', import.meta.url), { type: 'module' }), {
    respawned: () => api.reattach(),
  });
  const api = createWorkerChatApi(worker);
  // One probe, one set of receive rules and one picker flag for this page, made here and passed down.
  const probe = createPageProbe();
  // REACTION_POWER_LADDER: the browser's battery and this page's CPU pressure (a browser shows no heat or memory signal).
  startPagePower(reactions, {
    ...browserPower({ battery: true }), observer: () => probe.observer(),
    onLevel: (level, signals) => {
      document.documentElement.dataset.reactionPower = level;
      document.documentElement.dataset.reactionPowerWhy = JSON.stringify(signals);
    },
  });
  // The perf bench's window.__bench (bench/bench.mjs): only on a ?bench page, with the same page renderer the chat uses.
  installPageBench(() => pageRenderer(reactions, probe.observer()));
  const services = createPageServices(probe, createWebPartSource({ ...(isSecureContext && { caches }), probe, want: (key, part, missingFile) => (missingFile ? api.wantReactPart(key, part, true) : api.wantReactPart(key, part)), prefetch: (keys) => api.prefetchReactParts(keys) }));
  root.render(<ReactionFactoryContext.Provider value={reactions}><PageServicesProvider services={services}><WorkerGate api={api}><WebChat access={createBrowserChatAccess(api, probe)} auth={createWebAuthApi()} createDirectory={(onSessionEnded) => withOfflineTitles(createWebDirectory({ onSessionEnded }), api.titleCache())} /></WorkerGate></PageServicesProvider></ReactionFactoryContext.Provider>);
}

void start();
