// Plain values for the desktop chat session. No schema, framework or process type is imported here.

export interface ChatTarget {
  user: string;
  server: string;
  device: string;
}

export interface ChatConfiguration {
  user: string;
  server: string;
}

export interface ChatEndpoint {
  user: string;
  device: string;
  host: '127.0.0.1' | '::1';
  port: number;
}

export type KeyState = 'keystore_unavailable' | 'key_lost';
export type DatabaseFailure = 'E_DB_OPEN_FAILED' | 'E_DB_NEWER';
export type DatabaseOpenCode = DatabaseFailure | 'E_DB_KEY' | 'E_DB_IMPORT_INCOMPLETE';
export type WorkerState = 'off' | 'offline' | 'connecting' | 'syncing' | 'online' | 'unavailable';
export type BlockedState = KeyState | 'db_newer' | 'db_failed' | 'unavailable';

export interface DesktopChatStatus {
  state: WorkerState | BlockedState;
  node: string | null;
  user: string | null;
  server: string | null;
  pending: number;
  storageWarning?: 'draft_cleanup_incomplete';
}

/** The contract only lets through loopback names; the socket always dials an address, never a name. */
export function endpointFor(chat: ChatTarget): ChatEndpoint {
  const match = /^(.+):(\d+)$/.exec(chat.server)!;
  const host = match[1]!.toLowerCase() === '[::1]' ? '::1' : '127.0.0.1';
  return { user: chat.user, device: chat.device, host, port: Number(match[2]) };
}

export function sameServer(a: string, b: string): boolean {
  const [x, y] = [endpointFor({ user: '', device: '', server: a }), endpointFor({ user: '', device: '', server: b })];
  return x.host === y.host && x.port === y.port;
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
