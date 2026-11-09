import { randomUUID } from 'node:crypto';
import * as realFs from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { StoredSession, SessionStore } from '../../application/desktop-auth-ports';
import type { SafeStorageLike } from '../db/key-store';

/** What survives a restart of a signed-in desktop: the refresh token, when the session ends for good (local ms, so an
 * expired one is dropped without a network call), and who it belongs to. */
const Stored = z.object({
  refreshToken: z.string().min(1),
  sessionExpiresAt: z.number().int().positive(),
  user: z.object({ id: z.string().min(1), displayName: z.string() }),
});
export type { StoredSession };

type StoreFs = Pick<typeof realFs, 'readFile' | 'open' | 'mkdir' | 'rm' | 'rename'>;

/** The refresh token encrypted with the OS keystore (`safeStorage`), written like `key-store.ts` writes the database
 * key: to a temp file, synced, then renamed over the target, so a crash leaves the old token or the new one, never half. */
/** `load` is null when nothing usable is stored: no file, one this machine's key cannot open, or a malformed one. */
export function createRefreshStore(opts: { safeStorage: SafeStorageLike; file: string; fs?: StoreFs }): SessionStore {
  const { safeStorage, file } = opts;
  const fs = opts.fs ?? realFs;

  return {
    async load() {
      let wrapped: Buffer;
      try {
        wrapped = await fs.readFile(file);
      } catch {
        return null;
      }
      try {
        const parsed = Stored.safeParse(JSON.parse(safeStorage.decryptString(wrapped)));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    async save(session) {
      // Never fall back to plain text: a token a backup or another user could read defeats the encryption.
      if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
        throw new Error('The OS cannot encrypt the sign-in; it will not be remembered');
      }
      const tmp = `${file}.${randomUUID()}.tmp`;
      await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
      try {
        const handle = await fs.open(tmp, 'w', 0o600);
        try {
          await handle.writeFile(safeStorage.encryptString(JSON.stringify(Stored.parse(session))));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(tmp, file);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
    },
    async clear() {
      await fs.rm(file, { force: true });
    },
  };
}
