import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRefreshStore, type StoredSession } from '../../../src/main/adapters/auth/refresh-store';

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(`enc:${Buffer.from(s).toString('base64')}`),
  decryptString: (b: Buffer) => {
    const text = b.toString();
    if (!text.startsWith('enc:')) throw new Error('not encrypted by this key');
    return Buffer.from(text.slice(4), 'base64').toString();
  },
};
const session: StoredSession = { refreshToken: 'rt-secret-value', sessionExpiresAt: 1_900_000_000_000, user: { id: 'bob', displayName: 'Bob' } };

describe('refresh store', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'df-rt-')); file = path.join(dir, 'auth', 'session.bin'); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('round-trips a session and never writes the token in the clear', async () => {
    const store = createRefreshStore({ safeStorage, file });
    expect(await store.load()).toBeNull();
    await store.save(session);
    expect(await store.load()).toEqual(session);
    expect((await readFile(file)).toString()).not.toContain('rt-secret-value');
  });

  it('a corrupted, foreign or malformed file loads as null instead of throwing', async () => {
    const store = createRefreshStore({ safeStorage, file });
    await store.save(session);
    await writeFile(file, 'garbage');
    expect(await store.load()).toBeNull();
    await writeFile(file, safeStorage.encryptString('{"refreshToken":""}'));
    expect(await store.load()).toBeNull();
    await writeFile(file, safeStorage.encryptString('not json'));
    expect(await store.load()).toBeNull();
  });

  it('clear removes the file and is safe to repeat', async () => {
    const store = createRefreshStore({ safeStorage, file });
    await store.save(session);
    await store.clear();
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it('refuses to save when the OS cannot encrypt, rather than store a token in the clear', async () => {
    const store = createRefreshStore({ safeStorage: { ...safeStorage, isEncryptionAvailable: () => false }, file });
    await expect(store.save(session)).rejects.toThrow(/encrypt/i);
    expect(await store.load()).toBeNull();
  });
});
