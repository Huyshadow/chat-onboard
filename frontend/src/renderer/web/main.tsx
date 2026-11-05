import '../styles.css';
import { createRoot } from 'react-dom/client';
import { WebChat } from './WebChat';
import { createWebChatApi } from '../features/chat/adapters/web/api';
import { createBrowserChatAccess } from '../features/chat/adapters/web/chat-access';

createRoot(document.getElementById('root')!).render(<WebChat access={createBrowserChatAccess(createWebChatApi())} />);
