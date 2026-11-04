import { access, mkdir, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../../platform/logger';
import { legacyConvId } from '../../shared/legacy-chat';

const STATE_FILE = 'state.json';
const STATE_BACKUP = /^state\.json\..+\.bak$/;

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

export async function hasLegacy(dir: string): Promise<boolean> {
  return (await listDir(dir)).some((name) => name === STATE_FILE || legacyConvId(name) !== null);
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

export async function archiveLegacy(dir: string, log: Logger): Promise<void> {
  const names = (await listDir(dir)).filter((name) => name === STATE_FILE || STATE_BACKUP.test(name) || legacyConvId(name) !== null);
  if (names.length === 0) return;
  const target = join(dir, 'legacy');
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const name of names) {
    let dest = join(target, name);
    for (let n = 1; await exists(dest); n += 1) dest = join(target, `${name}.${n}`);
    await rename(join(dir, name), dest);
  }
  log.info('legacy.archived', { files: names.length });
}
