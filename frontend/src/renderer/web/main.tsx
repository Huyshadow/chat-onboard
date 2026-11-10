import '../styles.css';
import { createRoot } from 'react-dom/client';
import { WebChat } from './WebChat';
import { WorkerGate } from './WorkerGate';
import { createBrowserChatAccess } from '../features/chat/adapters/web/chat-access';
import { createWebAuthApi } from '../features/chat/adapters/web/auth-api';
import { createWebDirectory } from '../features/chat/adapters/web/directory-api';
import { createWorkerChatApi } from '../features/chat/adapters/web/worker-api';

const root = createRoot(document.getElementById('root')!);
const worker = new Worker(new URL('../../chat/web/chat.worker.ts', import.meta.url), { type: 'module' });
const api = createWorkerChatApi(worker);
root.render(<WorkerGate api={api}><WebChat access={createBrowserChatAccess(api)} auth={createWebAuthApi()} createDirectory={(onSessionEnded) => createWebDirectory({ onSessionEnded })} /></WorkerGate>);
