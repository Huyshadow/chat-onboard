import type {
  ChatConfiguration,
  ChatEndpoint,
  ChatTarget,
  DatabaseOpenCode,
  DesktopChatStatus,
  WorkerState,
} from '../../shared/domain/chat-session-domain';

/** Opaque to the application: only the key store and the database adapter know what a key is. */
export type StoreKey = object;
export type KeyResult = { status: 'ok'; key: StoreKey } | { status: 'unavailable' } | { status: 'lost' };

/** Owned ports. No hosts, paths, Electron or IPC types cross this boundary. */
export interface DesktopSessionDeps {
  storeDir(target: ChatTarget): string;
  keys: {
    load(dir: string): Promise<KeyResult>;
    reset(dir: string): Promise<unknown>;
  };
  database: {
    /** null closes. */
    open(request: { dir: string; key: StoreKey; user: string } | null): Promise<{ ok: boolean; code?: DatabaseOpenCode }>;
    unavailable(): boolean;
    clearDrafts(): Promise<{ cleared: boolean }>;
  };
  worker: {
    start(endpoint: ChatEndpoint): Promise<void>;
    stop(): Promise<void>;
    status(): { state: WorkerState; node: string | null; pending: number };
  };
  settings: {
    current(): ChatTarget | null;
    save(target: ChatTarget | null): Promise<void>;
  };
  /** Renderers waiting for a database port may now be given the current session's. */
  retargetDal(): void;
  announce(): void;
  /** After sign-out: the identity's cached media goes with it. */
  signedOut?(previous: ChatTarget): Promise<void>;
  newDevice(): string;
  log: {
    warn(event: string, fields?: Record<string, unknown>): void;
    error(event: string, fields?: Record<string, unknown>): void;
  };
}

export interface DesktopChatSession {
  configure(input: ChatConfiguration | null): Promise<void>;
  resume(): Promise<void>;
  /** Throws ChatSessionError('not_configured' | 'not_resettable'). */
  reset(): Promise<void>;
  status(): DesktopChatStatus;
  /** The database host's state changed; `open` is true once it can be read. */
  databaseState(open: boolean): void;
  /** True once the current configuration has been accepted and its database is open. */
  dalReady(): boolean;
}
