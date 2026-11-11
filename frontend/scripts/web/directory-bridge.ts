import { createDirectoryClient, DirectoryError, type DirectoryClient, type DirectoryErrorCode } from '@chat/adapters/directory/directory-client';
import { chatCreateConversation, chatPresence, chatSearchUsers, SEARCH_HITS } from '@shared/ipc/channels/chat';
import type { AuthBridge, BridgeReply, BridgeRequest } from './auth-bridge';

export interface DirectoryBridge {
  conversations(req: BridgeRequest): Promise<BridgeReply>;
  users(req: BridgeRequest, query: { q: string | null; limit: string | null }): Promise<BridgeReply>;
  /** `req.body` is the parsed JSON of the page's POST. */
  create(req: BridgeRequest): Promise<BridgeReply>;
  /** `users` is the page's comma-separated account names: at most 100, each a valid account name. */
  presence(req: BridgeRequest, query: { users: string | null }): Promise<BridgeReply>;
}

const STATUS: Record<DirectoryErrorCode, number> = { session_ended: 401, bad_request: 400, unknown_member: 404, unavailable: 503 };

const fail = (code: DirectoryErrorCode, cookies: string[] = []): BridgeReply => ({ status: STATUS[code], body: { error: code }, cookies });

/** The page's `limit` is a hint: anything that is not a positive whole number means the cap, and nothing exceeds it. */
function clampLimit(raw: string | null): number {
  const n = raw !== null && /^\d{1,6}$/.test(raw) ? Number(raw) : 0;
  return n >= 1 ? Math.min(n, SEARCH_HITS) : SEARCH_HITS;
}

/**
 * The browser's way to the account service's directory (browser parity spec, section 3). The page's CSP lets it
 * talk only to its own origin, so these three calls go through the bridge: it turns the refresh cookie into an
 * access token and calls fixed upstream paths with it. Nothing from the request chooses the path or a header.
 */
export function createDirectoryBridge(deps: { bridge: Pick<AuthBridge, 'token'>; baseUrl: string; fetch?: typeof fetch }): DirectoryBridge {
  /** Runs `use` with a directory client holding this session's access token; whatever cookies the token call set ride on the reply. */
  async function withClient(req: BridgeRequest, use: (client: DirectoryClient) => Promise<unknown>): Promise<BridgeReply> {
    const issued = await deps.bridge.token(req);
    if (issued.status !== 200) return issued.status === 401 ? fail('session_ended', issued.cookies) : fail('unavailable');
    const accessToken = typeof issued.body === 'object' && issued.body !== null && 'accessToken' in issued.body ? issued.body.accessToken : undefined;
    if (typeof accessToken !== 'string' || accessToken === '') return fail('unavailable');
    const client = createDirectoryClient({ baseUrl: deps.baseUrl, getToken: async () => accessToken, fetch: deps.fetch });
    try {
      return { status: 200, body: await use(client), cookies: issued.cookies };
    } catch (err) {
      return fail(err instanceof DirectoryError ? err.code : 'unavailable', issued.cookies);
    }
  }

  return {
    conversations: (req) => withClient(req, async (client) => ({ conversations: await client.list() })),

    async users(req, query) {
      const parsed = chatSearchUsers.request.safeParse({ query: query.q });
      if (!parsed.success) return fail('bad_request');
      return withClient(req, (client) => client.search(parsed.data.query, clampLimit(query.limit)));
    },

    async presence(req, query) {
      const names = [...new Set((query.users ?? '').split(',').map((name) => name.trim()).filter(Boolean))];
      const parsed = chatPresence.request.safeParse({ users: names });
      if (!parsed.success) return fail('bad_request');
      return withClient(req, async (client) => ({ online: await client.presence(parsed.data.users) }));
    },

    async create(req) {
      const parsed = chatCreateConversation.request.safeParse(req.body);
      if (!parsed.success) return fail('bad_request');
      return withClient(req, (client) => client.create(parsed.data));
    },
  };
}
