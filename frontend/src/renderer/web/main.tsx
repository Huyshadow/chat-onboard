import '../styles.css';
import { createRoot } from 'react-dom/client';
import { WebChat } from './WebChat';
import { WorkerGate } from './WorkerGate';
import { createWebChatApi } from '../features/chat/adapters/web/api';
import { createBrowserChatAccess } from '../features/chat/adapters/web/chat-access';
import { createWorkerChatApi } from '../features/chat/adapters/web/worker-api';

const root = createRoot(document.getElementById('root')!);

if (new URLSearchParams(location.search).get('bridge') === 'node') {
  // The escape hatch: the Node bridge runs the engine, the page only polls it.
  root.render(<WebChat access={createBrowserChatAccess(createWebChatApi())} />);
} else {
  const worker = new Worker(new URL('../../chat/web/chat.worker.ts', import.meta.url), { type: 'module' });
  const api = createWorkerChatApi(worker);
  root.render(<WorkerGate api={api}><WebChat access={createBrowserChatAccess(api)} /></WorkerGate>);
}
