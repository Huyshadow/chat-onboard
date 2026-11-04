import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { Logger } from './logger';

/** `migrations[n]` turns the body of a version-n file into the body of a version n+1 file. */
export type Migrations = Readonly<Record<number, (data: unknown) => unknown>>;

export type LoadResult<T> =
  | { status: 'ok'; value: T; migratedFrom: number | null }
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'readOnly'; reason: 'future_version' | 'migration_failed' | 'unreadable' };

export type VersionedFileFs = Pick<typeof fsp, 'readFile' | 'open' | 'rename' | 'rm'>;

export interface VersionedFile<T> {
  load(): Promise<LoadResult<T>>;
  /** Resolves true once the value (or a newer one coalesced after it) is on disk. */
  save(value: T): Promise<boolean>;
}

export interface VersionedFileOptions<T> {
  dir: string;
  fileName: string;
  version: number;
  schema: z.ZodType<T>;
  migrations: Migrations;
  logPrefix: string;
  log: Logger;
  fs?: VersionedFileFs;
  now?: () => number;
}

function assertMigrationChain(version: number, migrations: Migrations): void {
  for (let n = 1; n < version; n++) {
    if (typeof migrations[n] !== 'function') throw new Error(`missing migration from version ${n} to ${n + 1}`);
  }
  for (const key of Object.keys(migrations)) {
    const n = Number(key);
    if (!Number.isInteger(n) || n < 1 || n >= version) throw new Error(`unexpected migration key ${key}`);
  }
}

export function createVersionedFile<T>(opts: VersionedFileOptions<T>): VersionedFile<T> {
  assertMigrationChain(opts.version, opts.migrations);
  const fs = opts.fs ?? fsp;
  const now = opts.now ?? Date.now;
  const { log, logPrefix: prefix, version } = opts;
  const file = path.join(opts.dir, opts.fileName);
  let savingDisabled = false;
  let pendingBackup: { version: number; raw: string } | null = null;
  let loaded: Promise<LoadResult<T>> | null = null;
  let latest: T | null = null;
  let lastWrite = true;
  let tail: Promise<boolean> = Promise.resolve(true);

  const readOnly = (reason: 'future_version' | 'migration_failed' | 'unreadable'): LoadResult<T> => {
    savingDisabled = true;
    return { status: 'readOnly', reason };
  };

  async function quarantine(): Promise<LoadResult<T>> {
    try {
      await fs.rename(file, `${file}.corrupt-${now()}`);
      log.warn(`${prefix}.store_corrupt`);
      return { status: 'corrupt' };
    } catch (err) {
      log.error(`${prefix}.store_quarantine_failed`, { err });
      return readOnly('unreadable');
    }
  }

  function migrate(from: number, body: unknown): T | null {
    let data = body;
    try {
      for (let n = from; n < version; n++) data = opts.migrations[n]!(data);
    } catch (err) {
      log.error(`${prefix}.store_migration_failed`, { from, err });
      return null;
    }
    const parsed = opts.schema.safeParse(data);
    if (!parsed.success) {
      log.error(`${prefix}.store_migration_failed`, { from, issues: parsed.error.issues.map((i) => i.path.join('.')) });
      return null;
    }
    return parsed.data;
  }

  async function writeDurably(target: string, flags: 'w' | 'wx', data: string): Promise<void> {
    const handle = await fs.open(target, flags, 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  // The bytes we migrated are the only copy an older build can read, so they go beside the file,
  // durably, before it is replaced. An existing backup is never overwritten: if it holds different
  // bytes (the user rolled back, edited, and upgraded again) both copies are kept.
  async function backupBeforeFirstWrite(): Promise<boolean> {
    if (pendingBackup === null) return true;
    const { version: from, raw } = pendingBackup;
    const target = `${file}.v${from}.bak`;
    try {
      await writeDurably(target, 'wx', raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        log.error(`${prefix}.store_backup_failed`, { err });
        return false;
      }
      const existing = await fs.readFile(target, 'utf8').catch(() => null);
      if (existing !== raw) {
        try {
          await writeDurably(`${target}-${now()}`, 'wx', raw);
        } catch (err2) {
          log.error(`${prefix}.store_backup_failed`, { err: err2 });
          return false;
        }
      }
    }
    pendingBackup = null;
    return true;
  }

  async function writeAtomic(value: T): Promise<boolean> {
    if (!(await backupBeforeFirstWrite())) return false;
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeDurably(tmp, 'w', `${JSON.stringify({ version, ...value }, null, 2)}\n`);
      await fs.rename(tmp, file);
      return true;
    } catch (err) {
      log.error(`${prefix}.store_save_failed`, { err });
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      return false;
    }
  }

  async function readAndClassify(): Promise<LoadResult<T>> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
      log.error(`${prefix}.store_read_failed`, { err });
      return readOnly('unreadable');
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return quarantine();
    }
    if (typeof json !== 'object' || json === null || Array.isArray(json)) return quarantine();
    const { version: found, ...body } = json as Record<string, unknown>;
    if (typeof found !== 'number' || !Number.isInteger(found) || found < 1) return quarantine();

    if (found > version) {
      log.warn(`${prefix}.store_future_version`, { version: found });
      return readOnly('future_version');
    }
    if (found === version) {
      const parsed = opts.schema.safeParse(body);
      return parsed.success ? { status: 'ok', value: parsed.data, migratedFrom: null } : quarantine();
    }
    const migrated = migrate(found, body);
    if (migrated === null) return readOnly('migration_failed');
    pendingBackup = { version: found, raw };
    log.info(`${prefix}.store_migrated`, { from: found, to: version });
    return { status: 'ok', value: migrated, migratedFrom: found };
  }

  return {
    load() {
      loaded = readAndClassify();
      return loaded;
    },

    save(value) {
      latest = value;
      tail = tail.then(async () => {
        // A save that arrives before any load must still learn what is on disk first, or it would
        // write over a newer-version or corrupt file it never looked at.
        loaded ??= readAndClassify();
        await loaded;
        if (savingDisabled) return false;
        if (latest === null) return lastWrite;
        const snapshot = latest;
        latest = null;
        lastWrite = await writeAtomic(snapshot);
        return lastWrite;
      });
      return tail;
    },
  };
}
