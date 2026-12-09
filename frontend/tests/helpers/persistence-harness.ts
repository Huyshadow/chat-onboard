import { openChatPersistence } from '../../src/chat/adapters/storage/dal-store';
import { createPersistenceCoordinator, type PersistenceSnapshot } from '../../src/chat/application/engine/persistence';
import type { SyncStorage } from '../../src/chat/application/sync/sync-storage';
import type { PortClient } from '../../src/shared/ipc/port-client';
import type { Logger } from '../../src/platform/logger';
import { createAttachmentSourceRegistry } from '../../src/chat/adapters/media/attachment-source-registry';

/** A DAL store with the session's coordinator on top: outbox/view saves, and received rows through applyUpdates. */
export async function openPersistenceHarness(dal: PortClient, log: Logger) {
  const sources = createAttachmentSourceRegistry();
  const port = await openChatPersistence(dal, log, sources);
  const state = await port.load();
  const held = [...state.outbox.keys(), ...state.ids.recent.values()].map(Number).filter(Number.isSafeInteger);
  state.ids.last = Math.max(state.ids.last, ...held);
  const coordinator = createPersistenceCoordinator({ persistence: port, capture: () => state });
  return { ...state, ...coordinator, applyUpdates: (page: Parameters<SyncStorage['applyUpdates']>[0]) => port.applyUpdates(page), sources };
}
export type PersistenceHarness = PersistenceSnapshot & { applyUpdates: SyncStorage['applyUpdates']; saveState(): Promise<boolean>; flush(): Promise<unknown>; sources: ReturnType<typeof createAttachmentSourceRegistry> };
