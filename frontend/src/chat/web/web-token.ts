import { AuthError } from '../adapters/auth/auth-client';
import { parseServerList } from '../adapters/server/server-list';

/** An access token for HELLO from the Node bridge, which holds the refresh cookie the Worker never sees. A 401 means
 * the session is over; anything else (bridge down, auth service down) is transient and the client keeps retrying. */
export function createWebTokenSource(doFetch: typeof fetch = fetch): () => Promise<string> {
  return async () => {
    let res: Response;
    try {
      res = await doFetch('/api/auth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cache: 'no-store' });
    } catch {
      throw new AuthError('unavailable');
    }
    if (res.status === 401) throw new AuthError('session_ended');
    const body: unknown = res.ok ? await res.json().catch(() => null) : null;
    if (typeof body !== 'object' || body === null || !('accessToken' in body) || typeof body.accessToken !== 'string' || body.accessToken === '') throw new AuthError('unavailable');
    return body.accessToken;
  };
}

/** The chat servers from `/api/config`, as connect targets in the bridge's order. */
export function chatServersOf(config: unknown) {
  if (typeof config !== 'object' || config === null || !('chatServers' in config) || !Array.isArray(config.chatServers) || !config.chatServers.every((s) => typeof s === 'string')) throw new Error('bad config');
  return parseServerList(config.chatServers.join(','));
}

/** The device id this browser signed in with, from the bridge. The tokens are issued to it, so HELLO must carry it. */
export function createWebDeviceSource(doFetch: typeof fetch = fetch): () => Promise<string> {
  return async () => {
    let res: Response;
    try {
      res = await doFetch('/api/auth/session', { cache: 'no-store' });
    } catch {
      throw new AuthError('unavailable');
    }
    const body: unknown = res.ok ? await res.json().catch(() => null) : null;
    if (typeof body === 'object' && body !== null && 'device' in body && typeof body.device === 'string' && body.device !== '') return body.device;
    // Signed in nowhere (the cookie is gone or the session ended): not a transient failure.
    if (res.ok) throw new AuthError('session_ended');
    throw new AuthError('unavailable');
  };
}
