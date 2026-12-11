import { DIRECTORY_TIMEOUT_MS } from '@shared/limits';
import type { AccessResult } from '@renderer/features/chat/application/access/chat-access';
import type { ConversationTitle, DirectoryPort, Person } from '@renderer/features/chat/application/directory/directory-port';

/** What the bridge's `{ error }` names, as the desktop IPC codes the dialog already has copy for. */
const CODES: Record<string, string> = { session_ended: 'E_CHAT_NOT_CONFIGURED', unknown_member: 'E_NOT_FOUND', bad_request: 'E_VALIDATION' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isKind = (value: unknown): value is 'direct' | 'group' => value === 'direct' || value === 'group';
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isConvId = (value: unknown): value is number => isCount(value) && value > 0;

const isPerson = (value: unknown): value is Person => isRecord(value) && typeof value.id === 'string' && value.id !== '' && typeof value.displayName === 'string';
const isMember = (value: unknown): value is ConversationTitle['members'][number] => isRecord(value) && typeof value.userId === 'string' && value.userId !== '' && typeof value.name === 'string';
const isTitle = (value: unknown): value is ConversationTitle =>
  isRecord(value) && isConvId(value.convId) && isKind(value.kind) && (value.title === null || typeof value.title === 'string') && (value.peer === null || typeof value.peer === 'string') && isCount(value.memberCount)
  && Array.isArray(value.members) && value.members.every(isMember);

/** The page's side of the bridge's directory routes. It never sees a token: the bridge turns the refresh cookie into one.
 * `onSessionEnded` runs when the account session is over, so the page can sign out instead of showing "unavailable". */
export function createWebDirectory(opts: { fetch?: typeof fetch; onSessionEnded?: () => void } = {}): DirectoryPort {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));

  async function call<T>(path: string, init: RequestInit, read: (body: unknown) => T | null): Promise<AccessResult<T>> {
    let res: Response;
    try {
      res = await doFetch(path, { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS), ...init });
    } catch {
      return { ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } };
    }
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const named = isRecord(body) && typeof body.error === 'string' ? body.error : '';
      // A status the bridge did not name is a transient failure; only a session_ended (or a bare 401) signs the page out.
      const code = res.status < 500 ? (CODES[named] ?? (res.status === 401 ? CODES.session_ended : undefined)) : undefined;
      if (code === 'E_CHAT_NOT_CONFIGURED') opts.onSessionEnded?.();
      return { ok: false, error: { code: code ?? 'E_CHAT_UNAVAILABLE' } };
    }
    const data = read(body);
    return data === null ? { ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } } : { ok: true, data };
  }

  return {
    conversations: () =>
      call('/api/directory/conversations', { method: 'GET' }, (body) =>
        isRecord(body) && Array.isArray(body.conversations) && body.conversations.every(isTitle) ? { items: body.conversations } : null),
    searchUsers: ({ query }) =>
      call(`/api/directory/users?${new URLSearchParams({ q: query })}`, { method: 'GET' }, (body) =>
        isRecord(body) && Array.isArray(body.users) && body.users.every(isPerson) && isCount(body.total) ? { users: body.users, total: body.total } : null),
    presence: ({ users }) =>
      call(`/api/directory/presence?${new URLSearchParams({ users: users.join(',') })}`, { method: 'GET' }, (body) =>
        isRecord(body) && Array.isArray(body.online) && body.online.every((name) => typeof name === 'string') ? { online: body.online as string[] } : null),
    createConversation: (req) =>
      call('/api/directory/conversations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) }, (body) =>
        isRecord(body) && isConvId(body.convId) && isKind(body.kind) && (body.title === null || typeof body.title === 'string') && typeof body.created === 'boolean'
          ? { convId: body.convId, kind: body.kind, title: body.title, created: body.created }
          : null),
  };
}
