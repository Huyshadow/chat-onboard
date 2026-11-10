/** Owned ports of the desktop sign-in. The auth HTTP client, the token keeper and the encrypted file are adapters and
 * chat-application modules the composition root hands in; nothing here names them. */
export interface AuthUser { id: string; displayName: string }

export interface AuthTokens {
  accessToken: string;
  accessExpiresIn: number;
  refreshToken: string;
  sessionExpiresIn: number;
  user: AuthUser;
}

/** The auth service. Failures carry a `code`; `session_ended` is the one that ends the session. */
export interface AuthPort {
  login(req: { login: string; password: string; deviceId: string; platform: 'electron' }): Promise<AuthTokens>;
  refresh(refreshToken: string): Promise<AuthTokens>;
  logout(accessToken: string): Promise<void>;
}

/** What survives a restart. `sessionExpiresAt` is local ms, so an expired session is dropped without a network call. */
export interface StoredSession { refreshToken: string; sessionExpiresAt: number; user: AuthUser }

export interface SessionStore {
  load(): Promise<StoredSession | null>;
  save(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
}

/** Single-flight refresh bookkeeping for one token set: persists each rotation before handing out the new token. */
export interface TokenKeeperPort {
  getToken(): Promise<string>;
  current(): AuthTokens;
}
export type CreateTokenKeeper = (opts: {
  auth: Pick<AuthPort, 'refresh'>;
  initial: AuthTokens;
  now?: () => number;
  onRotated(tokens: AuthTokens): void | Promise<void>;
}) => TokenKeeperPort;

export const codeOf = (err: unknown): string | undefined => (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined);

/** Raised when there is no session to give a token for. The chat client reads `code` to sign the user out. */
export class NoSession extends Error {
  readonly code = 'session_ended';
  constructor() {
    super('auth session_ended');
    this.name = 'NoSession';
  }
}
