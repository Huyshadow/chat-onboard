import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { desktop } from './lib/desktop';
import { createDesktopChatAccess } from './features/chat/adapters/desktop/desktop-chat-access';
import { ReactionRendererFactory } from './features/chat/adapters/reaction-anim/renderer-factory';
import { loadBenchRenderers } from './features/chat/presentation/reactions/register-renderers';
import { ReactionFactoryContext } from './features/chat/presentation/reactions/renderer-context';
import { reactionConfigOf } from '@shared/reaction-config';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');

// Started without a top-level await: the bench renderers chunk imports from this entry chunk, so awaiting its import at
// the top level would wait on this module's own evaluation and the page would never render.
async function start(root: HTMLElement): Promise<void> {
  // REACTION_* from the main process (frontend/.env), before anything can make the page's reaction renderer.
  // The load/bench harness flag: main-thread renderers then record each frame's time.
  const reactions = new ReactionRendererFactory(reactionConfigOf(desktop.reactionConfig), { harness: window.__REACTION_LOAD_E2E__ === true });
  await loadBenchRenderers(reactions);

  // The reaction animation load seam (spec 5.7): only a window the load e2e opened carries the flag.
  if (window.__REACTION_LOAD_E2E__) {
    void import('./features/chat/presentation/reactions/load-bench').then(({ startReactionLoadBench }) => startReactionLoadBench(reactions));
  }

  const access = createDesktopChatAccess(desktop);
  createRoot(root).render(
    <StrictMode>
      <ReactionFactoryContext.Provider value={reactions}>
        <App access={access} />
      </ReactionFactoryContext.Provider>
    </StrictMode>,
  );
}

void start(root);
