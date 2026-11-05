import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { desktop } from './lib/desktop';
import { createDesktopChatAccess } from './features/chat/adapters/desktop/desktop-chat-access';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing');

const access = createDesktopChatAccess(desktop);
createRoot(root).render(
  <StrictMode>
    <App access={access} />
  </StrictMode>,
);
