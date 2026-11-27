import '../styles.css';
import { createRoot } from 'react-dom/client';
import { WebChat } from './WebChat';
import { WorkerGate } from './WorkerGate';
import { createBrowserChatAccess } from '../features/chat/adapters/web/chat-access';
import { createWebAuthApi } from '../features/chat/adapters/web/auth-api';
import { createWebDirectory } from '../features/chat/adapters/web/directory-api';
import { createWorkerChatApi } from '../features/chat/adapters/web/worker-api';
import { createRespawningWorker } from '../features/chat/adapters/web/respawning-worker';
import { withOfflineTitles } from '../features/chat/application/offline-directory';

// The KR1 browser seam: only a page the reaction e2e opened carries the bootstrap.
if ((window as { __REACTION_E2E__?: unknown }).__REACTION_E2E__) {
  void import('../../chat/web/reaction-harness').then(({ startReactionHarness }) =>
    startReactionHarness((window as unknown as { __REACTION_E2E__: Parameters<typeof startReactionHarness>[0] }).__REACTION_E2E__));
}
// The reaction animation load seam (spec 5.7): only a page the load e2e opened carries the flag.
if (window.__REACTION_LOAD_E2E__) {
  void import('../features/chat/presentation/reactions/load-bench').then(({ startReactionLoadBench }) => startReactionLoadBench());
}

const root = createRoot(document.getElementById('root')!);
// A Worker that dies is replaced after 1, 2, 5 s (v1/2 Task 9); its lock goes with it, and the new engine recovers.
const worker = createRespawningWorker(() => new Worker(new URL('../../chat/web/chat.worker.ts', import.meta.url), { type: 'module' }), {
  respawned: () => api.reattach(),
});
const api = createWorkerChatApi(worker);
root.render(<WorkerGate api={api}><WebChat access={createBrowserChatAccess(api)} auth={createWebAuthApi()} createDirectory={(onSessionEnded) => withOfflineTitles(createWebDirectory({ onSessionEnded }), api.titleCache())} /></WorkerGate>);
