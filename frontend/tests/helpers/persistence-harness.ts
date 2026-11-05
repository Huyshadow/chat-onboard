import { openChatPersistence } from '../../src/chat/adapters/storage/dal-store';
import { createPersistenceCoordinator, type PersistenceSnapshot } from '../../src/chat/application/persistence';
import type { PortClient } from '../../src/shared/ipc/port-client';
import type { Logger } from '../../src/platform/logger';
import { createAttachmentSourceRegistry } from '../../src/chat/adapters/media/attachment-source-registry';

export async function openPersistenceHarness(dal: PortClient, log: Logger) {
  const sources = createAttachmentSourceRegistry();
  const port = await openChatPersistence(dal, log, sources);
  const state = await port.load();
  const held = [...state.outbox.keys(), ...state.ids.recent.values()].map(Number).filter(Number.isSafeInteger);
  state.ids.last = Math.max(state.ids.last, ...held);
  const coordinator = createPersistenceCoordinator({ persistence: port, initial: state, capture: () => state,
    recover(id, cursor) { const c = state.convs.get(id); if (c) { c.cursor = cursor; c.above.clear(); } },
  });
  return { ...state, ...coordinator, sources };
}
export type PersistenceHarness = PersistenceSnapshot & { appendMessage: ReturnType<typeof createPersistenceCoordinator>['appendMessage']; saveState(): Promise<boolean>; flush(): Promise<unknown>; sources: ReturnType<typeof createAttachmentSourceRegistry> };
