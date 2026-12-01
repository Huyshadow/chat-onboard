import type { ConvState, OutboxAttachment, StoredMessage, UnsentRow, UnsentStatus, WriteOp } from '@shared/domain/chat-domain';

/**
 * The engine's in-memory copy of one unsent row, until the engine moves to the send queue (v1/2 Task 7). The store keeps
 * it in `messages` as an `UnsentRow` (`state` is the row's `status`); `toUnsentRow` / `fromUnsentRow` convert.
 */
export interface OutboxEntry {
  clientMsgId: string;
  convId: number;
  body: string;
  ts: number;
  state: UnsentStatus;
  attempts?: number;
  attachment?: OutboxAttachment;
}

/**
 * v1 ERD (schema v8): sent and unsent rows share the one `messages` table. `writeBatch` is one transaction;
 * `loadUnsent` lists my rows that are not sent, by client_msg_id (numeric: same-length decimal ids);
 * `maxClientMsgId` is the highest id a device used, sent or not ('' when none).
 */
export interface UnsentStorage {
  writeBatch(ops: WriteOp[]): Promise<void>;
  loadUnsent(): Promise<UnsentRow[]>;
  maxClientMsgId(device: string): Promise<string>;
}

/** Ids from the clock are decimal and grow in length: shorter first, then by text. */
export const byClientMsgId = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

export const fromUnsentRow = ({ status, attempts, ...rest }: UnsentRow): OutboxEntry => ({
  ...rest, state: status, ...(attempts > 0 && { attempts }), ...(rest.attachment && { attachment: { ...rest.attachment } }),
});

export const toUnsentRow = ({ state, attempts = 0, ...rest }: OutboxEntry): UnsentRow => ({
  ...rest, status: state, attempts, ...(rest.attachment && { attachment: { ...rest.attachment } }),
});

/**
 * Until the engine has its writer queue (Task 5/7) it saves whole snapshots: the ops that bring the stored unsent rows
 * from `before` (what the last committed save wrote) to `after`. A row that left the outbox is deleted only while it is
 * still unsent; one an ACK made sent stays.
 */
export function outboxOps(before: Map<string, OutboxEntry>, after: Map<string, OutboxEntry>): WriteOp[] {
  const ops: WriteOp[] = [];
  for (const [id, entry] of after) {
    const old = before.get(id);
    if (!old || JSON.stringify(old) !== JSON.stringify(entry)) ops.push({ op: 'saveUnsent', row: toUnsentRow(entry) });
    if (old && (old.attempts ?? 0) !== (entry.attempts ?? 0)) ops.push({ op: 'setAttempts', clientMsgId: id, attempts: entry.attempts ?? 0 });
  }
  for (const id of before.keys()) if (!after.has(id)) ops.push({ op: 'deleteUnsent', clientMsgId: id });
  return ops;
}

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

/**
 * The store refused a write for lack of room: a browser's QuotaExceededError, or the desktop DB process's
 * E_STORAGE_FULL (SQLITE_FULL). Retrying cannot help (spec G10).
 */
export function isStorageFull(err: unknown): boolean {
  if (err instanceof StorageFull) return true;
  if (err === null || typeof err !== 'object') return false;
  return ('name' in err && err.name === 'QuotaExceededError') || ('code' in err && err.code === 'E_STORAGE_FULL');
}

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
    convs: new Map([...snapshot.convs].map(([id, state]) => [id, { ...state }])),
    outbox: new Map([...snapshot.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
    ids: { last: snapshot.ids.last, recent: new Map(snapshot.ids.recent) },
  };
}


export interface PersistenceCoordinatorDeps {
  persistence: ChatPersistence;
  capture(): PersistenceSnapshot;
}

/**
 * Orders the session's outbox/view saves without holding up inbound handling. Received messages are not saved here:
 * the inbound queue writes them with applyUpdates, one transaction per page. The stores raise the view columns
 * (cursor, last_seq, read_seq) and never lower them, so a snapshot captured before a page landed cannot undo it.
 */
export function createPersistenceCoordinator(deps: PersistenceCoordinatorDeps) {
  let writes: Promise<void> = Promise.resolve();
  let generation = 1;
  let retired = false;
  let saveFailed = false;
  const pendingHashes = new Map<string, string>();
  function enqueue(work: () => Promise<void>) {
    writes = writes.then(work).catch(() => { saveFailed = true; });
  }
  return {
    saveState(hash?: { clientMsgId: string; sha256: string }): Promise<boolean | typeof STORAGE_FULL> {
      if (hash) pendingHashes.set(hash.clientMsgId, hash.sha256);
      const captured = clonePersistenceSnapshot(deps.capture());
      for (const [id, sha256] of pendingHashes) {
        const attachment = captured.outbox.get(id)?.attachment;
        if (!attachment || attachment.sha256 === sha256) pendingHashes.delete(id);
        else attachment.sha256 = sha256;
      }
      const capturedGeneration = generation;
      let resolve!: (ok: boolean | typeof STORAGE_FULL) => void;
      const outcome = new Promise<boolean | typeof STORAGE_FULL>((done) => { resolve = done; });
      enqueue(async () => {
        if (capturedGeneration !== generation) { resolve(false); return; }
        let ok = false;
        let full = false;
        try {
          const result = await deps.persistence.save(captured);
          ok = result.ok;
          full = !result.ok && result.quota === true;
        } catch { /* An uncertain write must be confirmed with the same identity. */ }
        if (capturedGeneration !== generation) { resolve(false); return; }
        saveFailed = !ok;
        resolve(ok || (full ? STORAGE_FULL : false));
      });
      return outcome.then((ok) => {
        if (ok !== true && hash && pendingHashes.get(hash.clientMsgId) === hash.sha256) pendingHashes.delete(hash.clientMsgId);
        return ok;
      });
    },
    async flush(): Promise<boolean> {
      const flushedGeneration = generation;
      const barrier = writes;
      await barrier;
      await deps.persistence.flush();
      return !retired && generation === flushedGeneration && !saveFailed;
    },
    invalidate() { retired = true; generation++; },
  };
}
