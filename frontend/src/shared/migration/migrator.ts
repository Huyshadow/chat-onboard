import type { AnyChannel, ResultOf } from '../ipc/contract';
import type { ChatSnapshot, ConvMeta, OutboxEntry, StoredMessage } from '../ipc/dal';
import { LEGACY_CHANNELS, MIGRATE_CHANNELS } from '../ipc/migrate';
import type { PortClient } from '../ipc/port-client';
import { LegacyLine, legacyStateFrom, type LegacyState, type LegacyStateReason } from '../legacy-chat';
import { MIGRATE_BATCH, RECENT_REQUESTS } from '../limits';

const [migrateBegin, migrateAppend, migrateFinish] = MIGRATE_CHANNELS;
const [legacyNext, legacyProgress] = LEGACY_CHANNELS;

export interface MigrationResult {
  messages: number;
  /** Lines that failed to parse or named another conversation, plus the state's skipped conversations, outbox entries and recent requests. */
  skipped: number;
  convs: number;
  clamped: number;
  state: LegacyStateReason;
}

export class MigrationRefused extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'MigrationRefused';
  }
}

function parseLine(raw: string, convId: number): StoredMessage | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = LegacyLine.safeParse(json);
  return parsed.success && parsed.data.convId === convId ? parsed.data : null;
}

function contiguousFromOne(seqs: Set<number>): number {
  let cursor = 0;
  while (seqs.has(cursor + 1)) cursor += 1;
  return cursor;
}

function snapshotOf(seqsByConv: Map<number, Set<number>>, state: LegacyState | null): ChatSnapshot {
  const ids = new Set<number>([...seqsByConv.keys(), ...Object.keys(state?.convs ?? {}).map(Number)]);
  const convs: ConvMeta[] = [...ids]
    .sort((a, b) => a - b)
    .map((convId) => {
      const cursor = contiguousFromOne(seqsByConv.get(convId) ?? new Set());
      const kept = state?.convs[String(convId)];
      const lastSeq = Math.max(kept?.lastSeq ?? 0, cursor);
      return { convId, cursor, lastSeq, readSeq: Math.min(kept?.readSeq ?? 0, lastSeq) };
    });

  // migrate:finish rolls back wholesale on a duplicate clientMsgId, and the last copy is the newest.
  const byId = new Map<string, OutboxEntry>();
  for (const entry of state?.outbox ?? []) byId.set(entry.clientMsgId, entry);
  const outbox = [...byId.values()];

  const recentRequests = (state?.recentRequests ?? []).slice(-RECENT_REQUESTS);
  const held = [...outbox.map((e) => e.clientMsgId), ...recentRequests.map(([, id]) => id)].map(Number).filter((n) => Number.isSafeInteger(n));
  return { convs, outbox, lastClientId: Math.max(state?.lastClientId ?? 0, ...held), recentRequests };
}

export async function runMigration(deps: { legacy: PortClient; dal: PortClient; newId?: () => string }): Promise<MigrationResult> {
  const newId = deps.newId ?? (() => crypto.randomUUID());

  async function call<C extends AnyChannel>(client: PortClient, channel: C, payload: unknown): Promise<Extract<ResultOf<C>, { ok: true }>['data']> {
    const result = (await client.call(channel, payload, newId())) as { ok: boolean; data?: unknown; error?: { code: string } };
    if (!result.ok) throw new MigrationRefused(result.error?.code ?? 'E_INTERNAL');
    return result.data as Extract<ResultOf<C>, { ok: true }>['data'];
  }

  await call(deps.dal, migrateBegin, undefined);

  const seqsByConv = new Map<number, Set<number>>();
  let lineSkips = 0;
  let consumed = 0;
  let legacyState = legacyStateFrom(undefined);

  for (;;) {
    const batch = await call(deps.legacy, legacyNext, undefined);
    if (batch.kind === 'end') break;
    if (batch.kind === 'state') {
      legacyState = legacyStateFrom(batch.envelope);
      continue;
    }
    const messages: StoredMessage[] = [];
    for (const raw of batch.lines) {
      const message = parseLine(raw, batch.convId);
      if (message) messages.push(message);
      else lineSkips += 1;
    }
    for (let i = 0; i < messages.length; i += MIGRATE_BATCH) {
      const chunk = messages.slice(i, i + MIGRATE_BATCH);
      await call(deps.dal, migrateAppend, { messages: chunk });
      const seqs = seqsByConv.get(batch.convId) ?? new Set<number>();
      for (const m of chunk) seqs.add(m.seq);
      seqsByConv.set(batch.convId, seqs);
    }
    consumed += batch.lines.length;
    await call(deps.legacy, legacyProgress, { done: consumed, total: Math.max(batch.total, consumed) });
  }

  const finished = await call(deps.dal, migrateFinish, snapshotOf(seqsByConv, legacyState.state));
  const { convs: skippedConvs, outbox, recent } = legacyState.skipped;
  return {
    messages: finished.messages,
    skipped: lineSkips + skippedConvs + outbox + recent,
    convs: finished.convs,
    clamped: finished.clamped,
    state: legacyState.reason,
  };
}
