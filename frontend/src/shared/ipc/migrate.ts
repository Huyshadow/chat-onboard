import { z } from 'zod';
import { defineChannel } from './contract';
import { ChatSnapshot, StoredMessage } from './dal';
import { ConvId } from './primitives';
import { MAX_LEGACY_LINE, MIGRATE_BATCH } from '../limits';

const Count = z.number().int().nonnegative();

export const migrateBegin = defineChannel({
  name: 'migrate:begin',
  request: z.undefined(),
  response: z.object({ ok: z.literal(true) }),
  errors: ['E_DB_UNAVAILABLE'],
  timeoutMs: 30_000,
  log: [],
});

export const migrateAppend = defineChannel({
  name: 'migrate:appendLegacy',
  request: z.object({ messages: z.array(StoredMessage).min(1).max(MIGRATE_BATCH) }),
  response: z.object({ stored: Count }),
  errors: ['E_DB_UNAVAILABLE'],
  timeoutMs: 30_000,
  log: [],
});

export const migrateFinish = defineChannel({
  name: 'migrate:finish',
  request: ChatSnapshot,
  response: z.object({ convs: Count, messages: Count, clamped: Count }),
  errors: ['E_DB_UNAVAILABLE'],
  timeoutMs: 30_000,
  log: [],
});

export const MIGRATE_CHANNELS = [migrateBegin, migrateAppend, migrateFinish] as const;

export const LegacyBatch = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('lines'), convId: ConvId, lines: z.array(z.string().max(MAX_LEGACY_LINE)).max(MIGRATE_BATCH), total: Count }).strict(),
  z.object({ kind: z.literal('state'), envelope: z.unknown() }).strict(),
  z.object({ kind: z.literal('end') }).strict(),
]);

export const legacyNext = defineChannel({
  name: 'legacy:next',
  request: z.undefined(),
  response: LegacyBatch,
  errors: ['E_LEGACY_UNREADABLE'],
  timeoutMs: 30_000,
  log: [],
});

export const legacyProgress = defineChannel({
  name: 'legacy:progress',
  request: z.object({ done: Count, total: Count }),
  response: z.object({ ok: z.literal(true) }),
  errors: ['E_LEGACY_UNREADABLE'],
  timeoutMs: 5_000,
  log: [],
});

export const LEGACY_CHANNELS = [legacyNext, legacyProgress] as const;
