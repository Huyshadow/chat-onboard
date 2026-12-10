import { z } from 'zod';
import { DIRECTORY_TIMEOUT_MS } from '@shared/limits';

/** `session_ended` is the one that signs the user out; `unavailable` (network, 5xx, anything unexpected) never does. */
export type DirectoryErrorCode = 'session_ended' | 'bad_request' | 'unknown_member' | 'unavailable';

export class DirectoryError extends Error {
  constructor(readonly code: DirectoryErrorCode) {
    super(`directory ${code}`);
    this.name = 'DirectoryError';
  }
}

export interface DirectoryUser { id: string; displayName: string }
export interface SearchResult { users: DirectoryUser[]; total: number }
export interface NewConversation { kind: 'direct' | 'group'; title?: string; members: string[] }
export interface CreatedConversation { convId: number; kind: 'direct' | 'group'; title: string | null; created: boolean }
export interface ListedConversation { convId: number; kind: 'direct' | 'group'; title: string | null; peer: string | null; memberCount: number; members: { userId: string; name: string }[] }

export interface DirectoryClient {
  search(query: string, limit: number): Promise<SearchResult>;
  create(req: NewConversation): Promise<CreatedConversation>;
  list(): Promise<ListedConversation[]>;
  /** Which of these accounts are online. Only people who share a conversation with the caller are ever reported. */
  presence(users: string[]): Promise<string[]>;
}

const Kind = z.enum(['direct', 'group']);
const SearchWire = z.object({ users: z.array(z.object({ id: z.string().min(1), display_name: z.string() })), total: z.number().int().nonnegative() });
const CreatedWire = z.object({ conv_id: z.number().int().positive(), kind: Kind, title: z.string().optional(), created: z.boolean() });
const ListWire = z.object({
  conversations: z.array(z.object({ conv_id: z.number().int().positive(), kind: Kind, title: z.string().nullable(), peer: z.string().nullable(), member_count: z.number().int().nonnegative(),
    // An older server sends no members: the dialog then falls back to account names.
    members: z.array(z.object({ id: z.string().min(1), display_name: z.string() })).default([]) })),
});

const PresenceWire = z.object({ online: z.array(z.string().min(1)) });

const CODES = new Set<string>(['session_ended', 'bad_request', 'unknown_member']);
const BY_STATUS: Record<number, DirectoryErrorCode> = { 400: 'bad_request', 401: 'session_ended' };

/** The server's `{"error": code}` wins for the codes it names; without one the status decides, and a 5xx or a
 * status nobody expects is a transient `unavailable`. */
async function failure(res: Response): Promise<DirectoryError> {
  const body: unknown = await res.json().catch(() => null);
  const code = typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
  if (res.status < 500 && typeof code === 'string' && CODES.has(code)) return new DirectoryError(code as DirectoryErrorCode);
  return new DirectoryError(res.status < 500 ? (BY_STATUS[res.status] ?? 'unavailable') : 'unavailable');
}

/** The search, create and list calls of "New chat", on the auth service's listener. The access token is asked for
 * on every call, so a refresh between two calls is picked up; a token that cannot be had says why (`session_ended`
 * only when the account session is over). */
export function createDirectoryClient(opts: { baseUrl: string; getToken(): Promise<string>; fetch?: typeof fetch; timeoutMs?: number }): DirectoryClient {
  const doFetch = opts.fetch ?? fetch;

  async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    let token: string;
    try {
      token = await opts.getToken();
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      throw new DirectoryError(code === 'session_ended' ? 'session_ended' : 'unavailable');
    }
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (body !== undefined) headers.set('content-type', 'application/json');
    let res: Response;
    try {
      res = await doFetch(`${opts.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(opts.timeoutMs ?? DIRECTORY_TIMEOUT_MS) });
    } catch {
      throw new DirectoryError('unavailable');
    }
    if (!res.ok) throw await failure(res);
    return res.json().catch(() => null);
  }

  function parsed<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
    const result = schema.safeParse(value);
    if (!result.success) throw new DirectoryError('unavailable');
    return result.data;
  }

  return {
    async search(query, limit) {
      const params = new URLSearchParams({ q: query, limit: String(limit) });
      const wire = parsed(SearchWire, await call('GET', `/users/search?${params}`));
      return { users: wire.users.map((u) => ({ id: u.id, displayName: u.display_name })), total: wire.total };
    },
    async create(req) {
      const wire = parsed(CreatedWire, await call('POST', '/conversations', req));
      return { convId: wire.conv_id, kind: wire.kind, title: wire.title ?? null, created: wire.created };
    },
    async list() {
      const wire = parsed(ListWire, await call('GET', '/conversations'));
      return wire.conversations.map((c) => ({ convId: c.conv_id, kind: c.kind, title: c.title, peer: c.peer, memberCount: c.member_count, members: c.members.map((m) => ({ userId: m.id, name: m.display_name })) }));
    },
    async presence(users) {
      const params = new URLSearchParams({ users: users.join(',') });
      return parsed(PresenceWire, await call('GET', `/presence?${params}`)).online;
    },
  };
}
