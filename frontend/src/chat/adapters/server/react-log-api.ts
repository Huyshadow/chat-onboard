import { z } from 'zod';
import { MAX_LOG_ROWS, REACT_LOG_PAGE } from '@shared/limits';
import type { LogPage, LogRow } from '@shared/domain/chat-domain';
import { reactsRequester, type ReactsClientOptions } from './reacts-api';

// GET /reacts/log?conv=&since=&limit= (protocol v11): the rows of a chat's react log after `since`, in seq order. This is how the
// receiver, the sender (for its own taps) and the scheduled sync learn the reactions of a chat; the device adds the rows up itself
// (react-state `foldLogRows`). The core's public mux, the same Bearer device token as the catalogue. SRC/backend
// internal/core/adapters/http/chat/reacts.go is the other side.

export type { LogPage, LogRow };

const Key = z.string().max(64);
const Safe = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const WireRow = z.object({
  seq: Safe.min(1),
  msg: Safe.min(1),
  user: z.string().min(1).max(64),
  key: Key,
  op: z.enum(['add', 'clear']),
  client_react_id: z.string().min(1).max(64).optional(),
  // A negative amount would add to a count by clearing it; the server never sends one.
  amount: Safe,
  at: z.string().max(64).refine((t) => Number.isFinite(Date.parse(t)), 'invalid time'),
}).refine((r) => r.key !== '' || (r.op === 'clear' && r.amount === 0), 'invalid react row');
const WireLog = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('OK'),
    // Go writes `[]` for no rows, but a nil slice would be null.
    rows: z.array(WireRow).max(MAX_LOG_ROWS).nullish().transform((r) => r ?? []),
    last_seq: Safe, log_start_seq: Safe, more: z.boolean(),
  }),
  z.object({ status: z.literal('RESYNC_REQUIRED'), since: Safe.optional(), log_start_seq: Safe, last_seq: Safe }),
  z.object({ status: z.literal('FORBIDDEN') }),
]);

export interface ReactLogApi {
  /** One page of `conv`'s log after `since` (0: from the start of what the server keeps). */
  log(conv: number, since: number, limit?: number): Promise<LogPage>;
}

export function createReactLogClient(opts: ReactsClientOptions): ReactLogApi {
  const { request, fail, json } = reactsRequester(opts);
  return {
    async log(conv, since, limit = REACT_LOG_PAGE) {
      const res = await request(`/reacts/log?conv=${conv}&since=${since}&limit=${limit}`);
      if (!res.ok) return fail(res);
      const out = await json(res, WireLog);
      if (out.status === 'FORBIDDEN') return { status: 'FORBIDDEN' };
      if (out.status === 'RESYNC_REQUIRED') return { status: 'RESYNC_REQUIRED', since: out.since ?? since, logStartSeq: out.log_start_seq, lastSeq: out.last_seq };
      return {
        status: 'OK',
        rows: out.rows.map((r): LogRow => ({
          seq: r.seq, msg: r.msg, user: r.user, key: r.key, op: r.op, amount: r.amount, at: r.at,
          ...(r.client_react_id && { clientReactId: r.client_react_id }),
        })),
        lastSeq: out.last_seq, logStartSeq: out.log_start_seq, more: out.more,
      };
    },
  };
}
