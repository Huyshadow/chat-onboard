import '../styles.css';
import { createRoot } from 'react-dom/client';
import { WebChat } from './WebChat';
import { createWebChatApi } from './api';
import { createBrowserChatAccess } from './chat-access';

createRoot(document.getElementById('root')!).render(<WebChat access={createBrowserChatAccess(createWebChatApi())} />);
