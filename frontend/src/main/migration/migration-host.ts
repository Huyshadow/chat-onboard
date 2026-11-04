import type { MessagePortMain } from 'electron';
import { createCrashBreaker, type CrashBreaker } from '../../platform/crash-breaker';
import { createEmitter } from '../../platform/emitter';
import type { Logger } from '../../platform/logger';
import { servedPort } from '../../platform/port-router';
import { realScheduler, type Scheduler } from '../../platform/scheduler';
import { EVENTS } from '../../shared/ipc/channel-names';
import type { DbHost } from '../db/db-host';
import type { LegacyProgress, LegacySource } from './legacy-source';
import type { MigrationWindow } from './migration-window';

export type MigrationOutcome = { ok: true; convs: number; messages: number } | { ok: false; reason: 'stopped' | 'breaker' };

export interface MigrationHost {
  /** After stop() every run() answers stopped without opening a window, until a sign-in arms it again. */
  run(dir: string): Promise<MigrationOutcome>;
  arm(): void;
  stop(): Promise<void>;
  /** stop() for good: nothing, arm() included, opens a window afterwards. For quitting. */
  shutdown(): Promise<void>;
  active(): { webContentsId: number } | null;
  /** What dalTarget asks: set from run() to settle; webContentsId is null while the window restarts. */
  target(): { webContentsId: number | null } | null;
  onActive(listener: (active: { webContentsId: number } | null) => void): () => void;
  progress(): LegacyProgress | null;
  onProgress(listener: (p: LegacyProgress) => void): () => void;
}

export interface MigrationHostOptions {
  open(): MigrationWindow;
  db: Pick<DbHost, 'attachPort' | 'onMigrated' | 'onLink'>;
  source(dir: string): LegacySource;
  newChannel(): { port1: MessagePortMain; port2: MessagePortMain };
  log: Logger;
  breaker?: CrashBreaker;
  schedule?: Scheduler;
  newId?: () => string;
}

const RESTART_DELAY_MS = 1_000;
const STALL_MS = 20_000;
const DB_DOWN_COUNT_MS = 15_000;

export function createMigrationHost(opts: MigrationHostOptions): MigrationHost {
  const { log } = opts;
  const breaker = opts.breaker ?? createCrashBreaker({ maxCrashes: 3, windowMs: 60_000 });
  const schedule = opts.schedule ?? realScheduler;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const progressEvents = createEmitter<LegacyProgress>((err) => log.warn('migration.listener_failed', { err }));

  const activeEvents = createEmitter<{ webContentsId: number } | null>((err) => log.warn('migration.listener_failed', { err }));
  let activeId: number | null = null;
  let migratePortId: string | null = null;
  let running: Promise<MigrationOutcome> | null = null;
  let finish: ((outcome: MigrationOutcome) => void) | null = null;
  let source: LegacySource | null = null;
  let win: MigrationWindow | null = null;
  let stopped = false;
  let shutDown = false;
  let cancelStall: (() => void) | null = null;
  let cancelDbWatch: (() => void) | null = null;
  let cancelRestart: (() => void) | null = null;
  let offWindow: (() => void) | null = null;
  let offRun: (() => void)[] = [];

  function dropWindow() {
    const w = win;
    win = null;
    migratePortId = null;
    if (activeId !== null) {
      activeId = null;
      activeEvents.emit(null);
    }
    cancelRestart?.();
    cancelRestart = null;
    cancelStall?.();
    cancelStall = null;
    offWindow?.();
    offWindow = null;
    w?.close();
  }

  function settle(outcome: MigrationOutcome) {
    const done = finish;
    if (!done) return;
    finish = null;
    dropWindow();
    for (const off of offRun) off();
    offRun = [];
    source?.close();
    source = null;
    running = null;
    cancelDbWatch?.();
    cancelDbWatch = null;
    done(outcome);
  }

  function kickStall() {
    const w = win;
    cancelStall?.();
    cancelStall = schedule(() => {
      cancelStall = null;
      if (win === w) died('stalled');
    }, STALL_MS);
  }

  // A database that never comes back must end the run in migration_failed, not leave it waiting for a link.
  function watchDb() {
    if (cancelDbWatch || !finish) return;
    cancelDbWatch = schedule(() => {
      cancelDbWatch = null;
      died('db_down', false);
      watchDb();
    }, DB_DOWN_COUNT_MS);
  }

  function died(reason: string, restart = true) {
    if (!finish) return;
    dropWindow();
    if (breaker.record()) {
      log.error('migration.breaker_open', { reason });
      settle({ ok: false, reason: 'breaker' });
      return;
    }
    log.warn('migration.window_restart', { reason });
    if (!restart) return;
    cancelRestart = schedule(() => {
      cancelRestart = null;
      start();
    }, RESTART_DELAY_MS);
  }

  function start() {
    if (!finish || !source || win) return;
    const kept = new Set<MessagePortMain>();
    const closeKept = () => {
      for (const p of kept) {
        try {
          p.close();
        } catch (err) {
          log.warn('migration.port_close_failed', { err });
        }
      }
    };
    const channel = () => {
      const c = opts.newChannel();
      kept.add(c.port1);
      kept.add(c.port2);
      return c;
    };
    try {
      const w = opts.open();
      win = w;
      const id = w.webContentsId;
      const legacy = channel();
      const migrate = channel();
      const read = channel();
      const migrateId = newId();
      const migrateOk = opts.db.attachPort(migrate.port2, 'migrate', migrateId, id);
      if (migrateOk) {
        kept.delete(migrate.port2);
        migratePortId = migrateId;
      }
      const readOk = migrateOk && opts.db.attachPort(read.port2, 'window', newId(), id);
      if (readOk) kept.delete(read.port2);
      if (!migrateOk || !readOk) {
        // A DB that is not accepting ports is waiting for its link to come back; that is not the window's death.
        closeKept();
        dropWindow();
        log.warn('migration.db_not_accepting');
        watchDb();
        return;
      }
      kept.delete(legacy.port2);
      source.attach(servedPort(legacy.port2));
      offWindow = w.onGone(() => died('window_gone'));
      legacy.port2.on('close', () => {
        if (win === w) died('ports_closed');
      });
      w.postPorts(EVENTS.sqlitePorts, [legacy.port1, migrate.port1, read.port1]);
      activeId = id;
      activeEvents.emit({ webContentsId: id });
      kickStall();
      log.info('migration.window_started', { webContentsId: id });
    } catch (err) {
      closeKept();
      log.warn('migration.start_failed', { err });
      died('start_failed');
    }
  }

  function run(dir: string): Promise<MigrationOutcome> {
    if (stopped || shutDown) return Promise.resolve({ ok: false, reason: 'stopped' });
    if (running) return running;
    const promise = new Promise<MigrationOutcome>((resolve) => {
      finish = resolve;
    });
    running = promise;
    breaker.reset();
    const own = opts.source(dir);
    source = own;
    const offProgress = own.onProgress((p) => progressEvents.emit(p));
    const offMigrated = opts.db.onMigrated((m) => {
      if (!finish) return;
      if (m.portId !== migratePortId) {
        log.warn('migration.stale_migrated');
        return;
      }
      settle({ ok: true, convs: m.convs, messages: m.messages });
    });
    const offActivity = own.onActivity(() => {
      if (win) kickStall();
    });
    const offLink = opts.db.onLink((up) => {
      if (!finish) return;
      if (up) {
        cancelDbWatch?.();
        cancelDbWatch = null;
        if (!win && !cancelRestart) start();
        return;
      }
      if (win) died('db_down', false);
      watchDb();
    });
    offRun.push(offProgress, offMigrated, offActivity, offLink);
    start();
    return promise;
  }

  return {
    run,
    arm() {
      stopped = shutDown;
    },
    async stop() {
      stopped = true;
      settle({ ok: false, reason: 'stopped' });
    },
    async shutdown() {
      shutDown = true;
      await this.stop();
    },
    active: () => (activeId === null ? null : { webContentsId: activeId }),
    target: () => (finish ? { webContentsId: activeId } : null),
    onActive: activeEvents.on,
    progress: () => (source ? source.progress() : null),
    onProgress: progressEvents.on,
  };
}
