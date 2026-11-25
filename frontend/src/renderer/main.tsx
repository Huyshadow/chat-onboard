import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { desktop } from './lib/desktop';
import { createDesktopChatAccess } from './features/chat/adapters/desktop/desktop-chat-access';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');

// The reaction animation load seam (spec 5.7): only a window the load e2e opened carries the flag.
if (window.__REACTION_LOAD_E2E__) {
  void import('./features/chat/presentation/reactions/load-bench').then(({ startReactionLoadBench }) => startReactionLoadBench());
}

const access = createDesktopChatAccess(desktop);
createRoot(root).render(
  <StrictMode>
    <App access={access} />
  </StrictMode>,
);
