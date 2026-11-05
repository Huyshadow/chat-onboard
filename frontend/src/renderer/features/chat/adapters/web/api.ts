import { WebChatSnapshot, type WebAction } from '../../../../../shared/web-chat';

export interface WebChatApi {
  snapshot(convId?: number): Promise<WebChatSnapshot>;
  action(action: WebAction, convId?: number): Promise<WebChatSnapshot>;
}

export function createWebChatApi(): WebChatApi {
  async function call(action?: WebAction, convId?: number): Promise<WebChatSnapshot> {
    let response: Response;
    try {
      response = await fetch(`/api/chat${convId === undefined ? '' : `?convId=${convId}`}`, {
        method: action ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        ...(action && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action) }),
      });
    } catch { throw new Error('Bridge unavailable. Check that pnpm web is running; your draft is kept.'); }
    const raw: unknown = await response.json();
    if (!response.ok) {
      const error = raw && typeof raw === 'object' && 'error' in raw && typeof raw.error === 'string' ? raw.error : 'Chat request failed.';
      throw new Error(error);
    }
    const parsed = WebChatSnapshot.safeParse(raw);
    if (!parsed.success) throw new Error('Invalid bridge response. Reload after restarting pnpm web.');
    return parsed.data;
  }
  return { snapshot: (convId) => call(undefined, convId), action: (action, convId) => call(action, convId) };
}
