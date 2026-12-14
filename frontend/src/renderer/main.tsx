import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { createPageReadyReporter } from './lib/perf';
import { createPageProbe } from './observe/probe';
import { createDesktopPartSource } from './features/chat/adapters/desktop/desktop-part-source';
import { createDesktopChatAccess } from './features/chat/adapters/desktop/desktop-chat-access';
import { ReactionRendererFactory } from './lib/reaction-anim/core/renderer-factory';
import { browserPower } from './lib/reaction-anim/browser-power';
import { startPagePower } from './lib/reaction-anim/page-power';
import { loadBenchRenderers } from './lib/reaction-anim/bench/register-renderers';
import { ReactionFactoryContext } from './features/chat/presentation/reactions/renderer-context';
import { createPageServices, PageServicesProvider } from './features/chat/presentation/shared/page-services';
import { reactionConfigOf } from '@shared/reaction-config';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');

// Started without a top-level await: the bench renderers chunk imports from this entry chunk, so awaiting its import at
// the top level would wait on this module's own evaluation and the page would never render.
async function start(root: HTMLElement): Promise<void> {
  // The preload bridge is read here and nowhere else; the pieces below get what they need from it as ports.
  const desktop = window.desktop;
  // REACTION_* from the main process (frontend/.env), before anything can make the page's reaction renderer.
  // The load/bench harness flag: main-thread renderers then record each frame's time.
  const reactions = new ReactionRendererFactory(reactionConfigOf(desktop.reactionConfig), { harness: window.__REACTION_LOAD_E2E__ === true });
  await loadBenchRenderers(reactions);

  // The reaction animation load seam (spec 5.7): only a window the load e2e opened carries the flag.
  if (window.__REACTION_LOAD_E2E__) {
    void import('./lib/reaction-anim/bench/load-bench').then(({ startReactionLoadBench }) => startReactionLoadBench(reactions));
  }

  // One probe, one set of receive rules and one picker flag for this window, made here and passed down.
  const probe = createPageProbe();
  // REACTION_POWER_LADDER: the main process's battery, heat and memory signals plus this page's CPU pressure.
  const power = desktop.power;
  const initial = power ? await power.current().then((r) => (r.ok ? r.data : null), () => null) : null;
  startPagePower(reactions, {
    ...browserPower(), ...(power && { initial, onSignals: power.onSignals }), observer: () => probe.observer(),
    onLevel: (level, signals) => {
      document.documentElement.dataset.reactionPower = level;
      document.documentElement.dataset.reactionPowerWhy = JSON.stringify(signals);
    },
  });
  const access = createDesktopChatAccess(desktop, probe);
  const services = createPageServices(probe, createDesktopPartSource(access.chat, probe));
  const readyReporter = createPageReadyReporter((marks) => desktop.perf.rendererReady(marks));
  createRoot(root).render(
    <StrictMode>
      <ReactionFactoryContext.Provider value={reactions}>
        <PageServicesProvider services={services}>
          <App access={access} readyReporter={readyReporter} />
        </PageServicesProvider>
      </ReactionFactoryContext.Provider>
    </StrictMode>,
  );
}

void start(root);
