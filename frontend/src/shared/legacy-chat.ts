import { z } from 'zod';
import { ClientMsgId, ConvId, Sha256Hex } from './ipc/primitives';
import { OutboxAttachment, type OutboxEntry, type StoredMessage } from './ipc/dal';
import { MAX_CHAT_BODY, MAX_DAL_CONVS, MAX_DAL_OUTBOX, RECENT_REQUESTS } from './limits';

// Shapes of the retired JSONL store, read as users' disks hold them; they never follow the live schemas.
// serverMsgId and sender are capped at the live StoredMessage's 64 (the old store had no cap): a longer one
// fails the line, which is skipped and counted, rather than becoming a row the DB process would refuse.
export const LegacyLine = z.object({
  convId: ConvId,
  seq: z.number().int().positive(),
  serverMsgId: z.string().max(64),
  sender: z.string().max(64),
  body: z.string().transform((body) => body.slice(0, MAX_CHAT_BODY)),
  ts: z.number(),
  attachment: z.object({ mediaId: z.uuid(), name: z.string().max(255), size: z.number().int().positive(), mime: z.string().max(255), sha256: Sha256Hex }).optional(),
  clientMsgId: ClientMsgId.optional(),
}) satisfies z.ZodType<StoredMessage, unknown>;

const LegacyOutboxEntry = z
  .object({
    clientMsgId: ClientMsgId,
    convId: ConvId,
    body: z.string().transform((body) => body.slice(0, MAX_CHAT_BODY)),
    ts: z.number(),
    state: z.enum(['uploading', 'pending', 'failed']),
    attachment: OutboxAttachment.optional(),
  })
  .strict();

const LegacyConv = z.object({ lastSeq: z.number().int().nonnegative(), readSeq: z.number().int().nonnegative() }).strict();
const LegacyRecent = z.tuple([z.uuid(), ClientMsgId]);

// Pieces are validated one by one so a single bad entry costs only itself; the container shape is all that can sink the state.
const LegacyStateShape = z
  .object({
    convs: z.record(z.string(), z.unknown()),
    outbox: z.array(z.unknown()),
    lastClientId: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().catch(undefined),
    recentRequests: z.array(z.unknown()).optional(),
  })
  .strict();

export interface LegacyState {
  convs: Record<string, { lastSeq: number; readSeq: number }>;
  outbox: OutboxEntry[];
  lastClientId?: number | undefined;
  recentRequests?: [string, string][] | undefined;
}

export interface LegacySkipped {
  convs: number;
  outbox: number;
  recent: number;
}

export const LEGACY_STATE_VERSION = 3;

export type LegacyStateReason = 'ok' | 'missing' | 'future_version' | 'unreadable';

const NO_SKIPS: LegacySkipped = { convs: 0, outbox: 0, recent: 0 };

export function legacyStateFrom(envelope: unknown): { state: LegacyState | null; reason: LegacyStateReason; skipped: LegacySkipped } {
  const none = (reason: LegacyStateReason) => ({ state: null, reason, skipped: { ...NO_SKIPS } });
  if (envelope === null || envelope === undefined) return none('missing');
  if (typeof envelope !== 'object' || Array.isArray(envelope)) return none('unreadable');
  const { version, ...body } = envelope as Record<string, unknown>;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return none('unreadable');
  if (version > LEGACY_STATE_VERSION) return none('future_version');
  const shape = LegacyStateShape.safeParse(body);
  if (!shape.success) return none('unreadable');

  const skipped = { ...NO_SKIPS };
  const convs: LegacyState['convs'] = {};
  let kept = 0;
  for (const [key, value] of Object.entries(shape.data.convs)) {
    const parsed = LegacyConv.safeParse(value);
    if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key)) || !parsed.success || kept >= MAX_DAL_CONVS) {
      skipped.convs += 1;
      continue;
    }
    convs[key] = parsed.data;
    kept += 1;
  }

  const outbox: OutboxEntry[] = [];
  for (const value of shape.data.outbox) {
    const parsed = LegacyOutboxEntry.safeParse(value);
    if (!parsed.success || outbox.length >= MAX_DAL_OUTBOX) skipped.outbox += 1;
    else outbox.push(parsed.data);
  }

  let recentRequests: [string, string][] | undefined;
  if (shape.data.recentRequests) {
    const valid: [string, string][] = [];
    for (const value of shape.data.recentRequests) {
      const parsed = LegacyRecent.safeParse(value);
      if (parsed.success) valid.push(parsed.data);
      else skipped.recent += 1;
    }
    skipped.recent += Math.max(0, valid.length - RECENT_REQUESTS);
    recentRequests = valid.slice(-RECENT_REQUESTS);
  }

  const state: LegacyState = { convs, outbox };
  if (shape.data.lastClientId !== undefined) state.lastClientId = shape.data.lastClientId;
  if (recentRequests) state.recentRequests = recentRequests;
  return { state, reason: 'ok', skipped };
}

export function legacyConvId(fileName: string): number | null {
  const match = /^conv-(\d+)\.jsonl$/.exec(fileName);
  const id = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
