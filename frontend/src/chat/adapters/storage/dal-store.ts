import { createWriteQueue } from '@chat/application/engine/write-queue';
import { realScheduler } from '@platform/scheduler';
import type { Logger } from '@platform/logger';
import {
  dalAppendPage, dalApplyUpdates, dalClaimWriter, dalClearCache, dalHistoryFrom, dalLoadUnsent, dalMaxClientMsgId, dalWriteBatch, dalSaveHistory, dalReceipts, dalSaveServerOffset, dalSyncState, dalMarkReactionPlayed, dalMembers, dalMessageReacts, dalUpsertMembers, dalConversations, dalLoad, dalReacts, dalSaveState, dalApplyReactLog, dalReactLastSeq, dalMarkReactResync, dalReactStates, dalMarkReactStale, dalStaleReacts, dalDueReactChats, dalKnownRevs, dalUpsertConversations, dalUpsertReacts, dalMyReacts, dalReactsRev, dalSetReactStill, dalSetReactPart, dalReactUploads, dalSaveReactUpload, dalDeleteReactUpload, dalFinishReactUpload,
  type ChatSnapshot,
  type UnsentRow as PersistedUnsentRow,
  type WriteOp as PersistedWriteOp,
} from '@shared/ipc/dal';
import type { AnyChannel, ResultOf } from '@shared/ipc/contract';
import type { PortClient } from '@shared/ipc/port-client';
import type { UnsentRow, WriteOp } from '@shared/domain/chat-domain';
import { MAX_DAL_CONVS } from '@shared/limits';
import { fromUnsentRow, outboxOps, type AppendBatch, type AppendResult, type ChatPersistence, type OutboxEntry, type PersistenceSnapshot, type SaveResult, type UnsentStorage } from '@chat/application/engine/persistence';
import type { ReactionCache } from '@chat/application/reactions/reaction-cache';
import type { SyncStorage } from '@chat/application/sync/sync-storage';
import { createAttachmentSourceRegistry, type AttachmentSourceRegistry } from '../media/attachment-source-registry';

export class DalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DalError';
  }
}

/**
 * Detached DAL adapter. Accepted writes share one queue so a later save cannot rewind an append; frame writes join
 * it too, so a frame lands after the append that stored its message. It is also the desktop's ReactionCache.
 */
export async function openChatPersistence(dal: PortClient, log: Logger, sources: AttachmentSourceRegistry = createAttachmentSourceRegistry()): Promise<ChatPersistence & ReactionCache & SyncStorage & UnsentStorage> {
  const opening = async <C extends AnyChannel>(channel: C, payload: unknown): Promise<Extract<ResultOf<C>, { ok: true }>['data']> => {
    const reply = await dal.call(channel, payload, crypto.randomUUID());
    if (!reply.ok) throw new DalError(reply.error.code, reply.error.message);
    return reply.data;
  };
  const loaded = await opening(dalLoad, undefined);
  await opening(dalClaimWriter, undefined);
  const fromDal = (row: PersistedUnsentRow): UnsentRow => {
    const { attachment, ...rest } = row;
    if (!attachment) return { ...rest };
    return { ...rest, attachment: { source: sources.register(attachment.path), name: attachment.name, size: attachment.size, mime: attachment.mime, ...(attachment.sha256 && { sha256: attachment.sha256 }), ...(attachment.mediaId && { mediaId: attachment.mediaId }) } };
  };
  const unsent = (await opening(dalLoadUnsent, undefined)).map(fromDal);
  const last = Number((await opening(dalMaxClientMsgId, {})).clientMsgId);
  const current: PersistenceSnapshot = {
    convs: new Map(loaded.convs.map(({ convId, ...meta }) => [convId, { ...meta }])),
    outbox: new Map(unsent.map((row) => [row.clientMsgId, fromUnsentRow(row)])),
    // Schema v8: the last id is the highest one this device used (its rows); request keys are not kept across a restart.
    ids: { last: Number.isSafeInteger(last) ? last : 0, recent: new Map() },
  };
  /** What the last committed save wrote: the next save writes only what changed since (no full-outbox rewrite). */
  let committed: Map<string, OutboxEntry> = new Map(current.outbox);
  let writes: Promise<unknown> = Promise.resolve();
  const copy = (value: PersistenceSnapshot): PersistenceSnapshot => ({
    convs: new Map([...value.convs].map(([id, state]) => [id, { ...state }])),
    outbox: new Map([...value.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
    ids: { last: value.ids.last, recent: new Map(value.ids.recent) },
  });
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const result = writes.then(work, work);
    writes = result.then(() => undefined, () => undefined);
    return result;
  };
  const call = async <C extends AnyChannel>(channel: C, payload: unknown): Promise<ResultOf<C>> => {
    try { return await dal.call(channel, payload, crypto.randomUUID()); }
    catch { return { ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding', retryable: true }, correlationId: '' } as ResultOf<C>; }
  };
    const ask = async <C extends AnyChannel>(channel: C, payload: unknown): Promise<Extract<ResultOf<C>, { ok: true }>['data']> => {
    const reply = await call(channel, payload);
    if (!reply.ok) throw new DalError(reply.error.code, reply.error.message);
    return reply.data;
  };
  /** The DAL carries an attachment by its path; a source this process no longer knows fails the whole batch. */
  function toDal(ops: WriteOp[]): PersistedWriteOp[] | undefined {
    const out: PersistedWriteOp[] = [];
    for (const o of ops) {
      if (o.op !== 'saveUnsent' || !o.row.attachment) { out.push(o as PersistedWriteOp); continue; }
      const attachment = o.row.attachment;
      const path = sources.resolve(attachment.source);
      if (!path) {
        log.error('chat.source_missing', { clientMsgId: o.row.clientMsgId });
        return undefined;
      }
      out.push({ op: 'saveUnsent', row: { ...o.row, attachment: { path, name: attachment.name, size: attachment.size, mime: attachment.mime, ...(attachment.sha256 && { sha256: attachment.sha256 }), ...(attachment.mediaId && { mediaId: attachment.mediaId }) } } });
    }
    return out;
  }

  const writeQueue = createWriteQueue<PersistedWriteOp>({
    commit: (ops) => serialize(async () => void (await ask(dalWriteBatch, ops))),
    schedule: realScheduler,
  });
  const afterBatch = <T>(work: () => Promise<T>): Promise<T> =>
    writeQueue.flush().catch(() => undefined).then(() => serialize(work));

  return {
    async load() { return copy(current); },
    append(batch: AppendBatch): Promise<AppendResult> {
      const captured = { ...batch, messages: batch.messages.map((message) => ({ ...message, ...(message.attachment && { attachment: { ...message.attachment } }) })), proposed: { ...batch.proposed } };
      return serialize(async () => {
        const reply = await call(dalAppendPage, { convId: captured.convId, messages: captured.messages, meta: { convId: captured.convId, ...captured.proposed } });
        if (!reply.ok) {
          log.error('chat.append_failed', { convId: captured.convId, count: captured.messages.length, code: reply.error.code });
          return { batchId: captured.batchId, generation: captured.generation, observedConversationRevision: captured.observedConversationRevision, ok: false };
        }
        return { batchId: captured.batchId, generation: captured.generation, observedConversationRevision: captured.observedConversationRevision, ok: true, committed: { ...captured.proposed } };
      });
    },
    save(snapshot: PersistenceSnapshot): Promise<SaveResult> {
      const captured = copy(snapshot);
      return serialize(async () => {
        if (captured.convs.size > MAX_DAL_CONVS) log.warn('chat.convs_capped', { dropped: captured.convs.size - MAX_DAL_CONVS, cap: MAX_DAL_CONVS });
        const ops = toDal(outboxOps(committed, captured.outbox));
        if (!ops) return { ok: false };
        if (ops.length > 0) {
          const written = await call(dalWriteBatch, ops);
          if (!written.ok) { log.error('chat.state_save_failed', { code: written.error.code }); return { ok: false }; }
        }
        committed = captured.outbox;
        const payload: ChatSnapshot = { convs: [...captured.convs].slice(0, MAX_DAL_CONVS).map(([convId, c]) => ({ convId, cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq })) };
        const reply = await call(dalSaveState, payload);
        if (!reply.ok) { log.error('chat.state_save_failed', { code: reply.error.code }); return { ok: false }; }
        return { ok: true };
      });
    },
    async flush() { await writeQueue.flush(); await writes; },
    writeQueueStats: () => writeQueue.stats(),
    applyUpdates: (page) => afterBatch(async () => void (await ask(dalApplyUpdates, {
      messages: page.messages, syncedIds: [...page.syncedIds], pts: page.pts, ...(page.snapshot ? { snapshot: true } : {}),
      ...(page.readIds && { readIds: [...page.readIds] }), ...(page.recalls && { recalls: page.recalls }), ...(page.heads && { heads: page.heads }),
    }))),
    loadHistoryFrom: (convId) => serialize(async () => (await ask(dalHistoryFrom, { convId })).historyFrom),
    saveHistory: (convId, messages, historyFrom) => serialize(async () => void (await ask(dalSaveHistory, { convId, messages, historyFrom }))),
    loadPts: () => serialize(async () => (await ask(dalSyncState, undefined)).pts),
    loadServerOffset: () => serialize(async () => (await ask(dalSyncState, undefined)).serverOffset),
    saveServerOffset: (offsetMs) => serialize(async () => void (await ask(dalSaveServerOffset, { offsetMs }))),
    loadSyncedIds: () => serialize(async () => new Map((await ask(dalSyncState, undefined)).syncedIds)),
    // Receipt rows ride the write queue with the other ops (one transaction per flush).
    saveReceipts: (rows) => writeQueue.push({ op: 'receipts', rows }),
    loadReceipts: () => afterBatch(() => ask(dalReceipts, undefined)),
    async writeBatch(ops) {
      const persisted = toDal(ops);
      if (!persisted) throw new DalError('E_SOURCE_MISSING', 'An attachment source is not known');
      await Promise.all(persisted.map((op) => writeQueue.push(op)));
    },
    loadUnsent: () => afterBatch(async () => (await ask(dalLoadUnsent, undefined)).map(fromDal)),
    maxClientMsgId: (device) => serialize(async () => (await ask(dalMaxClientMsgId, { device })).clientMsgId),
    clearCacheKeepUnsent: () => serialize(async () => {
      await ask(dalClearCache, undefined);
      // conv_state is gone, so the cursors this adapter loaded at open are too.
      current.convs = new Map();
    }),
    messageReacts: (convId, seq) => serialize(() => ask(dalMessageReacts, { convId, seq })),
    applyReactLog: (convId, rows, lastSeq, opts) => serialize(async () => (await ask(dalApplyReactLog, {
      convId, rows, lastSeq, ...(opts?.syncedAt !== undefined && { syncedAt: opts.syncedAt }), ...(opts?.play && { play: true }),
    })).applied),
    reactLastSeq: (convId) => serialize(async () => (await ask(dalReactLastSeq, { convId })).seq),
    markReactResync: (convId, logStartSeq) => serialize(async () => void (await ask(dalMarkReactResync, { convId, logStartSeq }))),
    reactStates: (convId, serverIds) => serialize(() => ask(dalReactStates, { convId, serverIds })),
    markReactStale: (convId, serverIds) => serialize(async () => void (await ask(dalMarkReactStale, { convId, serverIds }))),
    staleReacts: (convId) => serialize(() => ask(dalStaleReacts, { convId })),
    dueReactChats: (now, limit) => serialize(() => ask(dalDueReactChats, { now, limit })),
    knownRevs: (convId, serverIds) => serialize(() => ask(dalKnownRevs, { convId, serverIds })),
    markReactionPlayed: (convId, seq, rev) => serialize(async () => void (await ask(dalMarkReactionPlayed, { convId, seq, rev }))),
    upsertMembers: (convId, rows) => serialize(async () => void (await ask(dalUpsertMembers, { convId, rows }))),
    members: (convId) => serialize(() => ask(dalMembers, { convId })),
    upsertConversations: (rows) => serialize(async () => void (await ask(dalUpsertConversations, rows))),
    conversations: () => serialize(() => ask(dalConversations, undefined)),
    upsertReacts: (rows, catalogueRev) => serialize(async () => void (await ask(dalUpsertReacts, { rows, ...(catalogueRev !== undefined && { catalogueRev }) }))),
    reacts: () => serialize(() => ask(dalReacts, undefined)),
    myReacts: (ownerId) => serialize(() => ask(dalMyReacts, { ownerId })),
    reactsRev: () => serialize(async () => (await ask(dalReactsRev, undefined)).rev),
    reactUploads: () => serialize(() => ask(dalReactUploads, undefined)),
    saveReactUpload: (row) => serialize(async () => void (await ask(dalSaveReactUpload, row))),
    deleteReactUpload: (uploadId) => serialize(async () => void (await ask(dalDeleteReactUpload, { uploadId }))),
    finishReactUpload: (uploadId, react) => serialize(async () => void (await ask(dalFinishReactUpload, { uploadId, react }))),
    setReactStill: (reactKey, rev, staticPath) => serialize(async () => (await ask(dalSetReactStill, { reactKey, rev, staticPath })).saved),
    setReactPart: (reactKey, rev, part, localPath) => serialize(async () => (await ask(dalSetReactPart, { reactKey, rev, part, localPath })).saved),
  };
}
