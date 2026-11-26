import type { ConvState, OutboxEntry, StoredMessage } from '@shared/domain/chat-domain';

export interface PersistenceSnapshot {
  convs: Map<number, ConvState>;
  outbox: Map<string, OutboxEntry>;
  ids: { last: number; recent: Map<string, string> };
}

export interface AppendBatch {
  batchId: number;
  generation: number;
  observedConversationRevision: number;
  convId: number;
  messages: StoredMessage[];
  proposed: { cursor: number; lastSeq: number; readSeq: number };
}

export interface AppendResult {
  batchId: number;
  generation: number;
  observedConversationRevision: number;
  ok: boolean;
  committed?: { cursor: number; lastSeq: number; readSeq: number };
}

/** `quota`: the store had no room for the snapshot (a browser refusing an outbox Blob); nothing of it was written. */
export type SaveResult = { ok: true } | { ok: false; quota?: true };

/** What `saveState` resolves to instead of `false` when the store refused for quota. */
export const STORAGE_FULL = { ok: false, quota: true } as const;

/** A new outbox entry the store had no room for: it was taken back out, so it was never queued. */
export class StorageFull extends Error {
  constructor() {
    super('The message could not be saved: storage is full');
    this.name = 'StorageFull';
  }
}

export interface ChatPersistence {
  load(): Promise<PersistenceSnapshot>;
  append(batch: AppendBatch): Promise<AppendResult>;
  save(snapshot: PersistenceSnapshot): Promise<SaveResult>;
  flush(): Promise<void>;
}

export function clonePersistenceSnapshot(snapshot: PersistenceSnapshot): PersistenceSnapshot {
  return {
    convs: new Map([...snapshot.convs].map(([id, state]) => [id, { ...state, above: new Set(state.above) }])),
    outbox: new Map([...snapshot.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
    ids: { last: snapshot.ids.last, recent: new Map(snapshot.ids.recent) },
  };
}


export interface PersistenceCoordinatorDeps {
  persistence: ChatPersistence;
  initial: PersistenceSnapshot;
  capture(): PersistenceSnapshot;
  recover(convId: number, cursor: number): void;
}

/** Owns ordered durability outcomes without holding up inbound message handling. */
export function createPersistenceCoordinator(deps: PersistenceCoordinatorDeps) {
  const durable = new Map([...deps.initial.convs].map(([id, value]) => [id, { cursor: value.cursor, lastSeq: value.lastSeq, readSeq: value.readSeq }]));
  let queued = new Map<number, StoredMessage[]>();
  const pending = new Map<number, number>();
  let writes: Promise<void> = Promise.resolve();
  let nextBatch = 0;
  let generation = 1;
  let retired = false;
  let saveFailed = false;
  const pendingHashes = new Map<string, string>();
  const uncertain = new Map<number, Set<number>>();
  const revision = new Map<number, number>();
  const zero = () => ({ cursor: 0, lastSeq: 0, readSeq: 0 });
  function enqueue(work: () => Promise<void>) {
    writes = writes.then(work).catch(() => { saveFailed = true; });
  }
  function drainQueued() {
    const messages = queued;
    queued = new Map();
    const captured = clonePersistenceSnapshot(deps.capture());
    const capturedGeneration = generation;
    const batches = [...messages].map(([convId, entries]) => ({ batchId: ++nextBatch, generation: capturedGeneration, observedConversationRevision: revision.get(convId) ?? 0, convId, messages: entries, proposed: { ...(captured.convs.get(convId) ?? zero()) } }));
    enqueue(async () => {
      for (const batch of batches) {
        if (generation !== capturedGeneration) return;
        const baseline = durable.get(batch.convId) ?? zero();
        const unresolved = uncertain.get(batch.convId) ?? new Set<number>();
        const resolvedByBatch = new Set(batch.messages.map((message) => message.serverId));
        const remainingHoles = [...unresolved].filter((seq) => !resolvedByBatch.has(seq));
        const firstUncertain = Math.min(...remainingHoles, Number.POSITIVE_INFINITY);
        const candidate = { ...batch.proposed };
        // A proposal captured before an earlier append failed can include that missing sequence.
        // Keep its cursor behind the hole until a replay successfully stores that sequence.
        if (Number.isFinite(firstUncertain)) candidate.cursor = Math.min(candidate.cursor, firstUncertain - 1);
        // Only the final page may claim the contiguous cursor represented by the entire batch.
        let succeeded = true;
        for (let offset = 0; offset < batch.messages.length; offset += 200) {
          const final = offset + 200 >= batch.messages.length;
          const proposed = final ? candidate : baseline;
          let result: AppendResult;
          try { result = await deps.persistence.append({ ...batch, messages: batch.messages.slice(offset, offset + 200), proposed: { cursor: proposed.cursor, lastSeq: proposed.lastSeq, readSeq: proposed.readSeq } }); }
          catch { result = { ...batch, ok: false }; }
          if (generation !== capturedGeneration) return;
          if (result.batchId !== batch.batchId || result.generation !== batch.generation || result.observedConversationRevision !== batch.observedConversationRevision || !result.ok || !result.committed) { succeeded = false; break; }
          durable.set(batch.convId, { ...result.committed });
        }
        pending.set(batch.convId, (pending.get(batch.convId) ?? 1) - 1);
        if (!succeeded) {
          const holes = uncertain.get(batch.convId) ?? new Set<number>();
          for (const message of batch.messages) holes.add(message.serverId);
          uncertain.set(batch.convId, holes);
          deps.recover(batch.convId, durable.get(batch.convId)?.cursor ?? 0);
        } else if (unresolved.size) {
          const remaining = new Set([...unresolved].filter((seq) => !resolvedByBatch.has(seq)));
          if (remaining.size) uncertain.set(batch.convId, remaining);
          else uncertain.delete(batch.convId);
        }
      }
    });
  }
  return {
    appendMessage(message: StoredMessage) {
      revision.set(message.convId, (revision.get(message.convId) ?? 0) + 1);
      const entries = queued.get(message.convId);
      const copy = { ...message, ...(message.attachment && { attachment: { ...message.attachment } }) };
      if (entries) entries.push(copy);
      else {
        queued.set(message.convId, [copy]);
        pending.set(message.convId, (pending.get(message.convId) ?? 0) + 1);
      }
      if (queued.size === 1 && !entries) queueMicrotask(() => { if (queued.size) drainQueued(); });
    },
    saveState(hash?: { clientMsgId: string; sha256: string }): Promise<boolean | typeof STORAGE_FULL> {
      if (hash) pendingHashes.set(hash.clientMsgId, hash.sha256);
      if (queued.size) drainQueued();
      const captured = clonePersistenceSnapshot(deps.capture());
      for (const [id, sha256] of pendingHashes) {
        const attachment = captured.outbox.get(id)?.attachment;
        if (!attachment || attachment.sha256 === sha256) pendingHashes.delete(id);
        else attachment.sha256 = sha256;
      }
      const capturedGeneration = generation;
      const unsafe = new Set([...pending].filter(([, count]) => count > 0).map(([id]) => id));
      let resolve!: (ok: boolean | typeof STORAGE_FULL) => void;
      const outcome = new Promise<boolean | typeof STORAGE_FULL>((done) => { resolve = done; });
      enqueue(async () => {
        if (capturedGeneration !== generation) { resolve(false); return; }
        for (const [id, state] of captured.convs) {
          const committed = durable.get(id) ?? zero();
          state.cursor = unsafe.has(id) ? committed.cursor : Math.max(state.cursor, committed.cursor);
          state.lastSeq = Math.max(state.lastSeq, committed.lastSeq);
          state.readSeq = Math.max(state.readSeq, committed.readSeq);
        }
        let ok = false;
        let full = false;
        try {
          const result = await deps.persistence.save(captured);
          ok = result.ok;
          full = !result.ok && result.quota === true;
        } catch { /* An uncertain write must be confirmed with the same identity. */ }
        if (capturedGeneration !== generation) { resolve(false); return; }
        if (ok) for (const [id, state] of captured.convs) durable.set(id, { cursor: state.cursor, lastSeq: state.lastSeq, readSeq: state.readSeq });
        else saveFailed = true;
        if (ok) saveFailed = false;
        resolve(ok || (full ? STORAGE_FULL : false));
      });
      return outcome.then((ok) => {
        if (ok !== true && hash && pendingHashes.get(hash.clientMsgId) === hash.sha256) pendingHashes.delete(hash.clientMsgId);
        return ok;
      });
    },
    async flush(): Promise<boolean> {
      if (queued.size) drainQueued();
      const flushedGeneration = generation;
      const barrier = writes;
      await barrier;
      await deps.persistence.flush();
      return !retired && generation === flushedGeneration && !saveFailed && uncertain.size === 0;
    },
    invalidate() { retired = true; generation++; },
  };
}
