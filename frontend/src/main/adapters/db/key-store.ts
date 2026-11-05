import { randomUUID, randomBytes as nodeRandomBytes } from 'node:crypto';
import * as realFs from 'node:fs/promises';
import { join } from 'node:path';
import { createKeyedQueue } from '../../../platform/keyed-queue';
import type { Logger } from '../../../platform/logger';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(s: string): Buffer;
  decryptString(b: Buffer): string;
  getSelectedStorageBackend?(): string;
}

export type KeyLoad = { status: 'ok'; key: Buffer } | { status: 'unavailable' } | { status: 'lost' };

export const KEY_FILE = 'key.bin';
const KEY_BYTES = 32;
const DB_FILES = ['chat.db', 'chat.db-wal', 'chat.db-shm'];

export interface KeyStore {
  load(dir: string): Promise<KeyLoad>;
  /** Moves the key and the database files into `reset-<time>/` under dir and returns that folder; nothing is deleted. */
  reset(dir: string): Promise<string>;
}

export type KeyStoreFs = Pick<typeof realFs, 'readFile' | 'open' | 'mkdir' | 'rm' | 'rename' | 'access'>;

export function createKeyStore(opts: {
  safeStorage: SafeStorageLike;
  log: Logger;
  fs?: KeyStoreFs;
  randomBytes?: (n: number) => Buffer;
  now?: () => number;
}): KeyStore {
  const { safeStorage, log } = opts;
  const fs = opts.fs ?? realFs;
  const randomBytes = opts.randomBytes ?? nodeRandomBytes;
  const now = opts.now ?? Date.now;
  const queue = createKeyedQueue();

  async function mint(dir: string, file: string): Promise<KeyLoad> {
    const key = randomBytes(KEY_BYTES);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      const handle = await fs.open(tmp, 'w', 0o600);
      try {
        await handle.writeFile(safeStorage.encryptString(key.toString('base64')));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    log.info('db.key_minted');
    return { status: 'ok', key };
  }

  async function databaseExists(dir: string): Promise<boolean> {
    for (const name of DB_FILES) {
      try {
        await fs.access(join(dir, name));
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true;
      }
    }
    return false;
  }

  function lost(reason: string): KeyLoad {
    log.warn('db.key_lost', { reason });
    return { status: 'lost' };
  }

  async function loadOnce(dir: string): Promise<KeyLoad> {
    if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
      log.warn('db.keystore_unavailable');
      return { status: 'unavailable' };
    }
    const file = join(dir, KEY_FILE);
    let wrapped: Buffer;
    try {
      wrapped = await fs.readFile(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        if (await databaseExists(dir)) return lost('key_missing');
        return mint(dir, file);
      }
      // A key file that exists but will not read right now (permissions, I/O) is not a lost key: the state offers
      // Try again, never Reset.
      log.warn('db.keystore_unavailable', { reason: `read_${code ?? 'failed'}` });
      return { status: 'unavailable' };
    }
    let key: Buffer;
    try {
      key = Buffer.from(safeStorage.decryptString(wrapped), 'base64');
    } catch {
      return lost('unwrap_failed');
    }
    if (key.length !== KEY_BYTES) return lost('bad_length');
    return { status: 'ok', key };
  }

  async function setAside(dir: string): Promise<string> {
    const folder = join(dir, `reset-${new Date(now()).toISOString().replace(/[:.]/g, '-')}`);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    let moved = 0;
    for (const name of [KEY_FILE, ...DB_FILES]) {
      try {
        await fs.rename(join(dir, name), join(folder, name));
        moved += 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    log.info('db.reset_set_aside', { files: moved });
    return folder;
  }

  return {
    load: (dir) => queue.run(dir, () => loadOnce(dir)),
    reset: (dir) => queue.run(dir, () => setAside(dir)),
  };
}
