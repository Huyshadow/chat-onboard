// Plain values for the desktop chat session. No schema, framework or process type is imported here.

export interface ChatTarget {
  user: string;
  device: string;
}

export interface ChatConfiguration {
  user: string;
}

/** A chat server's address; the client starts at a device-specific one and fails over along the list. */
export interface ChatServerAddress {
  host: '127.0.0.1' | '::1';
  port: number;
}

export interface ChatEndpoint {
  user: string;
  device: string;
  servers: ChatServerAddress[];
}

export type KeyState = 'keystore_unavailable' | 'key_lost';
export type DatabaseFailure = 'E_DB_OPEN_FAILED' | 'E_DB_NEWER';
export type DatabaseOpenCode = DatabaseFailure | 'E_DB_KEY' | 'E_DB_IMPORT_INCOMPLETE';
export type WorkerState = 'off' | 'offline' | 'connecting' | 'syncing' | 'online' | 'unavailable' | 'storage_full' | 'sync_failed';
/** The account session is over (the server ended it): the login screen shows with a notice. */
export type SessionState = 'signedOut';
export type BlockedState = KeyState | 'db_newer' | 'db_failed' | 'unavailable';

/** ENGINE_READY as the windows see it (spec §6.3); `readyId` changes with every engine start, so a Page re-arms once. */
export interface EngineReadyView {
  readyId: number;
  last: number;
  serverOffset: number;
  unsent: { clientMsgId: string; convId: number; status: 'pending' | 'uploading' | 'failed' }[];
}

/** Per chat: unsent rows and what its send queue is doing. */
export interface ChatSendStateView {
  convId: number;
  pending: number;
  sendState: 'idle' | 'sending' | 'waiting_network' | 'rate_limited' | 'retrying';
  /** With `rate_limited`: how long the chat is paused. */
  retryAfterMs?: number;
}

export interface DesktopChatStatus {
  state: WorkerState | BlockedState | SessionState;
  node: string | null;
  user: string | null;
  device: string | null;
  pending: number;
  storageWarning?: 'draft_cleanup_incomplete';
  /** null until the engine posted ENGINE_READY, and again while it restarts. */
  engine?: EngineReadyView | null;
  sends?: ChatSendStateView[];
}

/** A lost or unavailable key outranks the database; a database that is down is read, never remembered. */
export function blockedState(key: KeyState | null, databaseDown: boolean, failure: DatabaseFailure | null): BlockedState | null {
  if (key !== null) return key;
  if (!databaseDown) return null;
  return failure === 'E_DB_NEWER' ? 'db_newer' : failure === 'E_DB_OPEN_FAILED' ? 'db_failed' : 'unavailable';
}

export type SessionFailure = 'not_configured' | 'not_resettable';

export class ChatSessionError extends Error {
  override name = 'ChatSessionError';
  constructor(readonly kind: SessionFailure) {
    super(kind);
  }
}
