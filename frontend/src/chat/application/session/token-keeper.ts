/** The structural slice of the auth client the keeper needs; the application layer names no adapter. */
interface Refresher<T extends Rotation> { refresh(refreshToken: string): Promise<T> }
interface Rotation { accessToken: string; accessExpiresIn: number; refreshToken: string }

/** Refresh when the access token has less than this left (the CS accepts a token for some seconds past exp). */
export const REFRESH_BEFORE_MS = 60_000;

export interface TokenKeeper<T extends Rotation> {
  /** A valid access token, refreshed first when it is about to run out. Rejections come from the auth client
   * (`session_ended` means the user must sign in again) or from `onRotated`. */
  getToken(): Promise<string>;
  current(): T;
}

/** Holds the one live token set of a signed-in device. A refresh rotates the refresh token, so the new set must
 * be saved (`onRotated`) before any caller sees the new access token: if the process dies right after, the
 * saved token is the rotated one (or, inside the server's grace window, still accepted). Concurrent callers
 * share one refresh; two would trade the same refresh token and the second would look like token theft. */
export function createTokenKeeper<T extends Rotation>(opts: {
  auth: Refresher<T>;
  initial: T;
  now?: () => number;
  onRotated(tokens: T): void | Promise<void>;
}): TokenKeeper<T> {
  const now = opts.now ?? Date.now;
  let tokens = opts.initial;
  let issuedAt = now();
  let unsaved = false;
  let inflight: Promise<void> | null = null;

  const expiresAt = () => issuedAt + tokens.accessExpiresIn * 1000;

  async function renew(): Promise<void> {
    if (now() > expiresAt() - REFRESH_BEFORE_MS) {
      tokens = await opts.auth.refresh(tokens.refreshToken);
      issuedAt = now();
      unsaved = true;
    }
    if (unsaved) {
      await opts.onRotated(tokens);
      unsaved = false;
    }
  }

  return {
    async getToken() {
      if (!inflight && now() <= expiresAt() - REFRESH_BEFORE_MS && !unsaved) return tokens.accessToken;
      inflight ??= renew().finally(() => { inflight = null; });
      await inflight;
      return tokens.accessToken;
    },
    current: () => tokens,
  };
}
