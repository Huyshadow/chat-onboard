import { z } from 'zod';
import { REACT_PULL_PAGE_BYTES } from '@shared/limits';
import type { PullChatReq, PullReq, PulledChat, PullRes, PulledMsg } from '@shared/domain/chat-domain';
import { reactsRequester, type ReactsClientOptions } from './reacts-api';

// POST /reacts/pull (protocol v10, spec §3): how the receiver and the scheduled sync learn the current reactions of messages by
// reaction_rev. One request shape for every variant (plan P1), one answer shape. The core's public mux, the same Bearer device
// token as the catalogue. SRC/backend internal/contract/proto/reacts.go is the other side.

export type { PullChatReq, PullReq, PulledChat, PullRes };

const Key = z.string().min(1).max(64);
const WireMsg = z.object({
  msg: z.number().int().positive(),
  rev: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  // Go sends `{}` and `[]`, never null, for a message with no reactions; a missing field reads as empty.
  counts: z.record(Key, z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)).nullish().transform((v) => v ?? {}),
  mine: z.array(Key).nullish().transform((v) => v ?? []),
  // My taps per emoji, and each who entry's taps; left out by an older server (each then counts 1).
  mine_counts: z.record(Key, z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)).optional(),
  who: z.array(z.object({ user: z.string().min(1).max(64), emoji: Key, count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(), reacted_at: z.string().max(64) })).optional(),
});
const WireLatest = z.object({ msg: z.number().int().positive(), user: z.string().min(1).max(64), emoji: Key, reacted_at: z.string().max(64) });
const WireChat = z.union([
  z.object({ conv: z.number().int().positive(), status: z.enum(['LOG_EXPIRED', 'FORBIDDEN']) }),
  // `msgs` is omitted when empty; a status this client does not know is not an empty answer.
  z.object({ conv: z.number().int().positive(), status: z.undefined().optional(), msgs: z.array(WireMsg).nullish().transform((v) => v ?? []), latest_on_mine: WireLatest.optional(), next_after: z.number().int().positive().optional() }),
]);
const WirePull = z.object({ status: z.literal('OK'), synced_at: z.string().min(1).max(64), chats: z.array(WireChat).nullish().transform((v) => v ?? []) });

export interface ReactPullApi {
  pull(req: PullReq): Promise<PullRes>;
}

export function createReactPullClient(opts: ReactsClientOptions): ReactPullApi {
  const { request, fail, json } = reactsRequester(opts);
  return {
    async pull(req) {
      const res = await request('/reacts/pull', { method: 'POST', body: JSON.stringify({ ...req, max_bytes: REACT_PULL_PAGE_BYTES }) });
      if (!res.ok) return fail(res);
      const out = await json(res, WirePull);
      return {
        status: 'OK',
        synced_at: out.synced_at,
        chats: out.chats.map((c): PulledChat => (c.status !== undefined
          ? { conv: c.conv, status: c.status }
          : { conv: c.conv, msgs: c.msgs.map((m): PulledMsg => ({ msg: m.msg, rev: m.rev, counts: m.counts, mine: m.mine, ...(m.mine_counts && { mine_counts: m.mine_counts }), ...(m.who && { who: m.who.map((w) => ({ user: w.user, emoji: w.emoji, ...(w.count !== undefined && { count: w.count }), reacted_at: w.reacted_at })) }) })), ...(c.latest_on_mine && { latest_on_mine: c.latest_on_mine }), ...(c.next_after !== undefined && { next_after: c.next_after }) })),
      };
    },
  };
}
