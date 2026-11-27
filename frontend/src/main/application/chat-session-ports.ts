import type {
  ChatConfiguration,
  ChatEndpoint,
  ChatSendStateView,
  EngineReadyView,
  ChatServerAddress,
  ChatTarget,
  DatabaseOpenCode,
  DesktopChatStatus,
  WorkerState,
} from '@shared/domain/chat-session-domain';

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
    open(request: { dir: string; key: StoreKey; user: string; device: string } | null): Promise<{ ok: boolean; code?: DatabaseOpenCode }>;
    unavailable(): boolean;
    clearDrafts(): Promise<{ cleared: boolean }>;
  };
  worker: {
    start(endpoint: ChatEndpoint): Promise<void>;
    stop(): Promise<void>;
    status(): { state: WorkerState; node: string | null; pending: number; engine?: EngineReadyView | null; sends?: ChatSendStateView[] };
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
  /** The chat servers the worker dials, in failover order. */
  servers: ChatServerAddress[];
  /** The account session. Failures carry a `code` (`session_ended` is the one that ends the session). */
  auth: {
    restore(): Promise<{ user: { id: string } } | null>;
    /** `deviceId` is the device the chat worker will say HELLO with: the server ties the session to it. */
    login(login: string, password: string, deviceId: string): Promise<{ user: { id: string } }>;
    logout(): Promise<{ notice: string | null }>;
  };
  log: {
    warn(event: string, fields?: Record<string, unknown>): void;
    error(event: string, fields?: Record<string, unknown>): void;
  };
}

export interface DesktopChatSession {
  /** Signs in as `login`; rejects with the account service's failure and changes nothing then. */
  login(login: string, password: string): Promise<void>;
  /** Closes the local session (the database files stay) and ends it on the account service. */
  logout(): Promise<{ notice: string | null }>;
  /** The account service ended the session: the same local close as a logout, then the login screen with a notice. */
  sessionEnded(): Promise<void>;
  /** The local half of signing in or out, with no account call: null closes the session. */
  configure(input: ChatConfiguration | null): Promise<void>;
  /** At startup: opens the remembered account session, or leaves the login screen when there is none. */
  resume(): Promise<void>;
  /** Opens the current identity again after a blocked or unavailable state. */
  tryAgain(): Promise<void>;
  /** Throws ChatSessionError('not_configured' | 'not_resettable'). */
  reset(): Promise<void>;
  status(): DesktopChatStatus;
  /** The database host's state changed; `open` is true once it can be read. */
  databaseState(open: boolean): void;
  /** True once the current configuration has been accepted and its database is open. */
  dalReady(): boolean;
}
