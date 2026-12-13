import { reactUploadViewOf, reactViewOf } from '@shared/domain/chat-domain';
import { StorageFull, type OutboxEntry } from '../engine/persistence';
import type { SessionCommand, SessionDeps, SessionIdentity, SessionReply, SessionResources } from './session-ports';

export const STORE_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;

export class SessionFailure extends Error {
  /** `notSaved`: the store had no room for the message (a browser's storage quota); nothing was queued. */
  constructor(readonly reason: 'notConfigured' | 'unavailable' | 'mediaUnavailable' | 'attachmentUnreadable' | 'notSaved', readonly admission = false) {
    super(reason);
  }
}

/** The engine could not admit the message (its save failed and it is not kept in memory). */
class MessageSubmissionUnavailable extends Error {}

/**
 * The hand-over of a Page-minted message. The same id again (an IPC retry) answers what the engine already has; the
 * same id with other content is refused, so one id never carries two messages.
 */
async function admit(s: SessionResources, entry: Omit<OutboxEntry, 'state'>, held: boolean): Promise<{ clientMsgId: string }> {
  const known = s.engine.outbox.get(entry.clientMsgId);
  if (known) {
    if (known.convId !== entry.convId || known.body !== entry.body) throw new SessionFailure('unavailable');
    return { clientMsgId: entry.clientMsgId };
  }
  const saved = await s.engine.submit(entry, undefined, held);
  if (!saved) throw new MessageSubmissionUnavailable();
  return { clientMsgId: entry.clientMsgId };
}

/** Adapter reports an unavailable store separately from a composition/programming failure. */
export class SessionOpenUnavailable extends Error {
  constructor(readonly error: unknown) {
    super('Session storage is unavailable');
  }
}

export interface ChatSession {
  start(identity: SessionIdentity): Promise<void>;
  execute(command: SessionCommand, signal?: AbortSignal): Promise<SessionReply>;
  stop(): Promise<void>;
  reconnect(): Promise<void>;
  /** Window focus / tab visible: the session's engine asks getDifference. */
  front(): Promise<void>;
  /** Invalidates the old generation synchronously, before queued shutdown can begin. */
  storeChanged(available: boolean): Promise<void>;
}

export function createChatSession(deps: SessionDeps): ChatSession {
  let chain: Promise<unknown> = Promise.resolve();
  let active: SessionResources | null = null;
  let activeGeneration = -1;
  let generation = 0;
  let available = false;
  let wanted: SessionIdentity | null = null;
  let cancelRetry: (() => void) | null = null;
  let retryGeneration = 0;
  let cancelInspection: (() => void) | null = null;

  function invalidate() {
    generation++;
    cancelInspection?.();
    dropRetry();
  }

  async function inspect(s: SessionResources, file: Extract<SessionCommand, { op: 'attach' }>['file']) {
    let cancel!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new SessionFailure('unavailable'));
    });
    cancelInspection = cancel;
    try { return await Promise.race([s.inspectAttachment(file), cancelled]); }
    finally { if (cancelInspection === cancel) cancelInspection = null; }
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = chain.then(work);
    chain = run.catch(() => undefined);
    return run;
  }

  function dropRetry() {
    retryGeneration++;
    cancelRetry?.();
    cancelRetry = null;
  }

  async function drain(resource: SessionResources) {
    try {
      resource.halt();
    } finally {
      try {
        if (!await resource.flush()) deps.failed('flushFailed');
      } catch (error) {
        deps.failed('flushFailed', error);
      } finally {
        resource.dispose();
      }
    }
  }

  async function retire() {
    dropRetry();
    const old = active;
    active = null;
    if (old) await drain(old);
  }

  async function open(identity: SessionIdentity, attempt = 0) {
    await retire();
    if (!available) {
      deps.state('offline');
      return;
    }
    const token = generation;
    let resource: SessionResources;
    try {
      resource = await deps.open(identity, () => available && generation === token && active === resource);
    } catch (error) {
      if (!(error instanceof SessionOpenUnavailable)) throw error;
      if (generation !== token) return;
      deps.failed('openFailed', error.error, attempt);
      const delay = STORE_RETRY_MS[attempt];
      deps.state(delay === undefined ? 'unavailable' : 'offline');
      if (delay !== undefined) {
        const retryToken = retryGeneration;
        const relevant = () => wanted === identity && !active && generation === token && retryGeneration === retryToken;
        cancelRetry = deps.schedule(() => {
          if (!relevant()) return;
          cancelRetry = null;
          void enqueue(async () => {
            if (relevant()) await open(identity, attempt + 1);
          }).catch((err: unknown) => deps.failed('runtimeFailed', err));
        }, delay);
      }
      return;
    }
    if (generation !== token) {
      await drain(resource);
      return;
    }
    active = resource;
    activeGeneration = token;
    resource.start();
  }

  async function dispatch(command: SessionCommand, s: SessionResources): Promise<SessionReply> {
    switch (command.op) {
      case 'send':
        return admit(s, { clientMsgId: command.clientMsgId, convId: command.convId, body: command.body, ts: command.ts }, command.held === true);
      case 'markRead':
        return { readSeq: s.engine.markRead(command.convId) };
      case 'receipts':
        return { receipts: s.engine.receipts(command.convId) };
      case 'history':
        // A session without a history client (tests, an old wiring) has nothing more than what is stored.
        return s.history ? s.history(command.convId, command.older, command.beforeSeq) : { loaded: 0, more: false };
      case 'discard':
        return { discarded: s.engine.discard(command.clientMsgId) };
      case 'reactBatch':
        // Relayed as it is; the lane resends the same ids when no ACK comes (a false here is the same as a lost frame).
        return { sent: s.engine.sendReacts(command.convId, command.ops) };
      case 'reactView': {
        const { op: _op, ...view } = command;
        s.reactView?.(view);
        return { accepted: true };
      }
      case 'reactPull':
        // Settles when the pull is done; a pull that failed already marked its messages stale, so the lane goes on to resend either way.
        await s.reactPull?.();
        return { pulled: true };
      case 'markReactionPlayed':
        // The device keeps the revision so a restart does not play it again (spec 5.6).
        await s.markReactionPlayed(command.convId, command.seq, command.rev);
        return { played: true };
      case 'reactUpload':
        if (!s.stageReact) throw new SessionFailure('unavailable');
        return s.stageReact(command.pick);
      case 'reactUploads': {
        if (!s.reactCatalogue || !s.reactUploads) throw new SessionFailure('unavailable');
        const [uploads] = await Promise.all([s.reactUploads.list(), s.reactCatalogue.load()]);
        return { uploads: uploads.map(reactUploadViewOf), catalogue: s.reactCatalogue.rows().map(reactViewOf) };
      }
      case 'reactDismiss':
        if (!s.reactUploads) throw new SessionFailure('unavailable');
        await s.reactUploads.dismiss(command.uploadId);
        return { accepted: true };
      case 'reactDelete':
        if (!s.reactUploads) throw new SessionFailure('unavailable');
        await s.reactUploads.deleteReact(command.reactKey);
        void s.reactCatalogue?.sync().catch(() => undefined);
        return { accepted: true };
      case 'wantReactPart':
        // Fire and forget: the download runs in the catalogue's queue; a session with no catalogue has nothing to fetch.
        s.reactCatalogue?.want(command.key, command.part, command.missingFile ? { missingFile: true } : undefined);
        return { accepted: true };
      case 'prefetchReactParts':
        s.reactCatalogue?.prefetch(command.keys);
        return { accepted: true };
      case 'retry': {
        const attachment = s.engine.outbox.get(command.clientMsgId)?.attachment;
        if (attachment && !attachment.mediaId && s.connected() && !s.mediaAvailable()) return { retried: false };
        const retried = s.engine.retry(command.clientMsgId);
        if (retried) {
          s.resetAttachment(command.clientMsgId);
          s.kickAttachments();
        }
        return { retried };
      }
      case 'attach': {
        let result: { clientMsgId: string };
        const known = s.engine.outbox.get(command.clientMsgId);
        if (known) {
          // An IPC retry of an attach already admitted: the file is not inspected or queued twice.
          if (known.convId !== command.convId || !known.attachment) throw new SessionFailure('unavailable');
          result = { clientMsgId: command.clientMsgId };
        } else {
          if (s.connected() && !s.mediaAvailable()) throw new SessionFailure('mediaUnavailable');
          const attachment = await inspect(s, command.file);
          // DAL replacement may happen during inspection, outside this serial chain.
          if (active !== s || activeGeneration !== generation || !available) throw new SessionFailure('unavailable');
          if (!attachment) throw new SessionFailure('attachmentUnreadable');
          result = await admit(s, { clientMsgId: command.clientMsgId, convId: command.convId, body: command.body, ts: command.ts, attachment }, false);
        }
        if (active === s && activeGeneration === generation && s.engine.outbox.get(result.clientMsgId)?.state === 'uploading' && s.mediaAvailable()) s.kickAttachments();
        return result;
      }
    }
  }

  return {
    start(identity) {
      if (active) invalidate();
      return enqueue(async () => { wanted = identity; await open(identity); });
    },
    execute(command, signal) {
      const token = generation;
      return enqueue(async () => {
        if (signal?.aborted) throw signal.reason;
        if (token !== generation || !active || !available || activeGeneration !== generation) throw new SessionFailure(wanted ? 'unavailable' : 'notConfigured', true);
        try {
          return await dispatch(command, active);
        } catch (error) {
          if (error instanceof MessageSubmissionUnavailable) throw new SessionFailure('unavailable');
          if (error instanceof StorageFull) throw new SessionFailure('notSaved');
          throw error;
        }
      });
    },
    stop() {
      invalidate();
      return enqueue(async () => { wanted = null; await retire(); });
    },
    reconnect: () => enqueue(async () => { if (active && activeGeneration === generation) active.reconnect(); }),
    front: () => enqueue(async () => { if (active && activeGeneration === generation) active.front(); }),
    storeChanged(next) {
      available = next;
      invalidate();
      const token = generation;
      return enqueue(async () => {
        if (token !== generation) return;
        if (next && active && activeGeneration === token) return;
        if (next && wanted) await open(wanted);
        else {
          await retire();
          if (!next) deps.state('offline');
        }
      });
    },
  };
}
