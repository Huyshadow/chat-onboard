import type { Logger } from '@platform/logger';
import type { FromWorker } from '@shared/web-worker-protocol';
import type { BrowserMediaClientOptions } from '../adapters/media/media-api';
import type { MediaApi } from '../adapters/media/uploader';
import type { ChatAddress } from '../adapters/server/client-core';
import type { Connect } from '../adapters/server/socket';
import type { DifferencePort } from '@chat/application/engine/chat-engine';

export interface BrowserRuntimeDeps {
  post(m: FromWorker): void;
  locks: LockManager;
  idb: IDBFactory;
  keyRange: typeof IDBKeyRange;
  /** Where downloaded react parts are kept (Cache Storage). Absent outside a secure context: parts are then never downloaded and pills draw their placeholder. */
  caches?: CacheStorage;
  connect: Connect;
  /** The chat servers the bridge relays to, in the order it lists them; the client starts at its device's index and fails over. */
  servers: ChatAddress[];
  /** A fresh access token for HELLO. Rejecting with `AuthError('session_ended')` ends the session. */
  getToken(): Promise<string>;
  /** The device id the tokens are issued to; HELLO must carry the same one. Without it the store's own id is used. */
  deviceId?(): Promise<string>;
  log: Logger;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  newId(): string;
  /** The media client uploads go through; tests hand theirs a fake fetch. */
  createMediaClient?(opts: BrowserMediaClientOptions): MediaApi;
  /** The getDifference client; tests hand theirs. Default: the page origin's /api (see createSessionResources below). */
  createDifference?(who: { user: string; device: string }): DifferencePort;
  /** The fetch of the react catalogue client (its stills too); tests hand theirs. Default: the global one. */
  reactsFetch?: typeof fetch;
}
