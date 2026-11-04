import { FromDb, type ToDb } from '../../db/control-protocol';
import { createCrashBreaker } from '../../platform/crash-breaker';
import { createEmitter } from '../../platform/emitter';
import { relayWorkerLog, type Logger } from '../../platform/logger';
import { realScheduler, type Scheduler } from '../../platform/scheduler';
import type { StoredAttachment } from '../../shared/ipc/dal';
import type { UtilityLink } from '../workers/spawn-utility';

export type DbLink = UtilityLink<ToDb>;
export type DbState = 'off' | 'opening' | 'open' | 'unavailable';
export type DbOpenResult = { ok: boolean; code?: 'E_DB_OPEN_FAILED' | 'E_DB_NEWER' | 'E_DB_KEY'; hasData?: boolean };
export interface DbTarget {
  file: string;
  key: Buffer;
  user: string;
  allowLegacyDraftImport: boolean;
}

export interface DbHostOptions {
  spawn(): DbLink;
  log: Logger;
  newId?: () => string;
  now?: () => number;
  requestTimeoutMs?: number;
  restartDelayMs?: number;
  drainTimeoutMs?: number;
  breaker?: { maxCrashes: number; windowMs: number };
  schedule?: Scheduler;
}

export interface DbHost {
  /** null closes. Resolves once `opened` arrived (ok or not); rejects never. */
  open(target: DbTarget | null): Promise<DbOpenResult>;
  clearDrafts(): Promise<{ cleared: boolean }>;
  mediaInfo(mediaId: string): Promise<StoredAttachment | null>;
  /** Hands a channel end to the running worker; false when the database is not open. */
  attachPort(port: unknown, role: 'window' | 'chat' | 'migrate', portId: string, peerId: number): boolean;
  /** up: the database opened and ports may be attached. down: the process is gone or closed, and so is every port into it. */
  onLink(listener: (up: boolean) => void): () => void;
  /** The migrate port `portId` committed a legacy import. */
  onMigrated(listener: (m: { portId: string; convs: number; messages: number }) => void): () => void;
  state(): DbState;
  /** Whether the database that last opened held rows (and no unfinished migration) at that moment. */
  hasData(): boolean;
  /** What the database is open (or opening) for; never the key. */
  openTarget(): { file: string; user: string } | null;
  onState(listener: (state: DbState) => void): () => void;
  dispose(): Promise<void>;
}

const OPEN_FAILED: DbOpenResult = { ok: false, code: 'E_DB_OPEN_FAILED' };

export function createDbHost(opts: DbHostOptions): DbHost {
  const { log } = opts;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const now = opts.now ?? Date.now;
  const schedule = opts.schedule ?? realScheduler;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 2_500;
  const restartDelayMs = opts.restartDelayMs ?? 1_000;
  const drainTimeoutMs = opts.drainTimeoutMs ?? 2_000;
  const breaker = createCrashBreaker({ ...(opts.breaker ?? { maxCrashes: 3, windowMs: 60_000 }), now });

  let target: DbTarget | null = null;
  let link: DbLink | null = null;
  let generation = 0;
  let disposed = false;
  let up = false;
  let openedWithData = false;
  let current: DbState = 'off';
  let cancelRestart: (() => void) | null = null;
  let openWaiters: ((result: DbOpenResult) => void)[] = [];
  const pending = new Map<string, { resolve(media: StoredAttachment | null): void; cancel(): void }>();
  const pendingClears = new Map<string, { resolve(result: { cleared: boolean }): void; cancel(): void }>();
  const drainWaiters = new Map<number, () => void>();
  const draining = new Set<Promise<void>>();
  const listenerFailed = (err: unknown) => log.error('db.listener_failed', { err });
  const stateEvents = createEmitter<DbState>(listenerFailed);
  const linkEvents = createEmitter<boolean>(listenerFailed);
  const migratedEvents = createEmitter<{ portId: string; convs: number; messages: number }>(listenerFailed);

  function setState(next: DbState) {
    if (next === current) return;
    current = next;
    stateEvents.emit(next);
  }

  function setUp(next: boolean) {
    if (next === up) return;
    up = next;
    linkEvents.emit(next);
  }

  function settleOpen(result: DbOpenResult) {
    const waiters = openWaiters;
    openWaiters = [];
    for (const w of waiters) w(result);
  }

  function settle(requestId: string, media: StoredAttachment | null) {
    const p = pending.get(requestId);
    if (!p) return;
    pending.delete(requestId);
    p.cancel();
    p.resolve(media);
  }

  function settleClear(requestId: string, cleared: boolean) {
    const request = pendingClears.get(requestId);
    if (!request) return;
    pendingClears.delete(requestId);
    request.cancel();
    request.resolve({ cleared });
  }

  function failClears() {
    for (const id of [...pendingClears.keys()]) settleClear(id, false);
  }

  function failPending() {
    failClears();
    for (const id of [...pending.keys()]) settle(id, null);
  }

  function onMessage(gen: number, raw: unknown) {
    const parsed = FromDb.safeParse(raw);
    if (!parsed.success) {
      log.warn('db.bad_worker_message');
      return;
    }
    const m = parsed.data;
    // A closing worker is already retired from `generation`, but its 'closed' is exactly what we wait for.
    if (m.type === 'closed') {
      drainWaiters.get(gen)?.();
      return;
    }
    if (gen !== generation) return;
    switch (m.type) {
      case 'ready':
        return;
      case 'opened':
        if (m.ok) {
          openedWithData = m.hasData === true;
          setState('open');
          setUp(true);
          settleOpen(m.hasData === undefined ? { ok: true } : { ok: true, hasData: m.hasData });
        } else {
          setState('unavailable');
          setUp(false);
          settleOpen({ ok: false, code: m.code ?? 'E_DB_OPEN_FAILED' });
        }
        return;
      case 'migrated':
        migratedEvents.emit({ portId: m.portId, convs: m.convs, messages: m.messages });
        return;
      case 'draftsCleared':
        settleClear(m.requestId, m.cleared);
        return;
      case 'mediaInfo':
        settle(m.requestId, m.media);
        return;
      case 'log':
        relayWorkerLog(log, 'db', m);
        return;
    }
  }

  function spawn(): DbLink {
    const gen = ++generation;
    const l = opts.spawn();
    link = l;
    l.onMessage((raw) => onMessage(gen, raw));
    l.onExit((code) => {
      drainWaiters.get(gen)?.();
      if (gen !== generation) return;
      link = null;
      generation++;
      failPending();
      setUp(false);
      settleOpen(OPEN_FAILED);
      if (disposed || target === null) return;
      const tripped = breaker.record();
      log.error('db.worker_exited', { code, crashes: tripped ? opts.breaker?.maxCrashes ?? 3 : breaker.recent });
      if (tripped) {
        setState('unavailable');
        return;
      }
      setState('opening');
      cancelRestart = schedule(() => {
        cancelRestart = null;
        if (target && !link && !disposed) postOpen(target);
      }, restartDelayMs);
    });
    return l;
  }

  function postOpen(t: DbTarget) {
    const l = link ?? spawn();
    l.post({ type: 'open', file: t.file, key: t.key.toString('base64'), user: t.user, allowLegacyDraftImport: t.allowLegacyDraftImport });
  }

  async function shutdown(): Promise<void> {
    cancelRestart?.();
    cancelRestart = null;
    failPending();
    settleOpen(OPEN_FAILED);
    setUp(false);
    if (!link) {
      await Promise.all(draining);
      return;
    }
    const l = link;
    const gen = generation;
    link = null;
    generation++;
    const drain = new Promise<void>((resolve) => {
      const cancel = schedule(resolve, drainTimeoutMs);
      drainWaiters.set(gen, () => {
        cancel();
        resolve();
      });
      l.post({ type: 'close' });
    }).then(() => {
      drainWaiters.delete(gen);
      l.kill();
    });
    draining.add(drain);
    try {
      await drain;
    } finally {
      draining.delete(drain);
    }
  }

  async function open(next: DbTarget | null): Promise<DbOpenResult> {
    // A target can change inside the same worker generation. Retire its outstanding cleanup.
    failClears();
    target = next;
    openedWithData = false;
    breaker.reset();
    if (next === null) {
      setState('off');
      await shutdown();
      return { ok: true };
    }
    cancelRestart?.();
    cancelRestart = null;
    setState('opening');
    setUp(false);
    const result = new Promise<DbOpenResult>((resolve) => openWaiters.push(resolve));
    postOpen(next);
    return result;
  }

  return {
    open,

    hasData: () => openedWithData,

    clearDrafts() {
      if (!link || !up) return Promise.resolve({ cleared: false });
      const l = link;
      const requestId = newId();
      return new Promise<{ cleared: boolean }>((resolve) => {
        const cancel = schedule(() => settleClear(requestId, false), requestTimeoutMs);
        pendingClears.set(requestId, { resolve, cancel });
        try { l.post({ type: 'clearDrafts', requestId }); }
        catch { settleClear(requestId, false); }
      });
    },

    mediaInfo(mediaId) {
      if (!link || !up) return Promise.resolve(null);
      const l = link;
      const requestId = newId();
      return new Promise<StoredAttachment | null>((resolve) => {
        const cancel = schedule(() => {
          log.warn('db.request_timeout', { requestTimeoutMs });
          settle(requestId, null);
        }, requestTimeoutMs);
        pending.set(requestId, { resolve, cancel });
        l.post({ type: 'mediaInfo', requestId, mediaId });
      });
    },

    attachPort(port, role, portId, peerId) {
      if (!link || !up) return false;
      link.post({ type: 'port', role, portId, peerId }, [port]);
      return true;
    },

    onLink: linkEvents.on,
    onMigrated: migratedEvents.on,
    state: () => current,
    openTarget: () => (target ? { file: target.file, user: target.user } : null),
    onState: stateEvents.on,

    async dispose() {
      disposed = true;
      await open(null);
    },
  };
}
