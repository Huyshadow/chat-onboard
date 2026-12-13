import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@platform/logger';
import { MAX_REACT_PART_BYTES, reactPartLocalPath, reactPartSha } from '@shared/react-part-path';
import type { ReactPartFiles } from '@chat/application/reactions/react-part-files';
import { errorFields } from '@shared/observe/counts-hash';
import { noopObserver, type ReactObserver } from '@shared/observe/event';

const PART_WRITE_ERROR = { type: 'part_write_failed', component: 'react-parts', retryable: true };
/** The temp file of one save: `<sha256>.<uuid>.tmp`. */
const TEMP_NAME = /^[0-9a-f]{64}\.[0-9a-f-]{36}\.tmp$/;

/** `userData/reacts`: shared by every identity on this machine, since a part is named by its content. */
export const reactPartsDir = (userDataDir: string): string => path.join(userDataDir, 'reacts');

/** The bytes of one part, read only from inside `dir` and only by a validated sha256 (or `r/<sha256>`); null when absent or oversized. */
export async function readReactPart(dir: string, ref: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const sha = reactPartSha(ref);
  if (sha === null) return null;
  let file: fs.FileHandle;
  try {
    file = await fs.open(path.join(dir, sha), 'r');
  } catch {
    return null;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_REACT_PART_BYTES) return null;
    return new Uint8Array(await file.readFile());
  } finally {
    await file.close();
  }
}

export interface DesktopReactPartsDeps {
  dir: string;
  log?: Pick<Logger, 'warn'>;
  /** `react.part_write_failed` for the collector too (the error as `stack_hash`, never its text). */
  observe?: ReactObserver;
}

export function createDesktopReactParts({ dir, log, observe = noopObserver }: DesktopReactPartsDeps): ReactPartFiles {
  return {
    async has(sha256) {
      if (reactPartSha(sha256) !== sha256) return false;
      return fs.stat(path.join(dir, sha256)).then((s) => s.isFile(), () => false);
    },

    async save(sha256, bytes) {
      if (reactPartSha(sha256) !== sha256) throw new Error('Invalid react part sha256');
      if (bytes.byteLength > MAX_REACT_PART_BYTES || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('React part does not match its sha256');
      const target = path.join(dir, sha256);
      // Each save writes its own temp file: two saves of the same part both end in a rename of complete bytes.
      const temp = `${target}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, target);
      } catch (err) {
        log?.warn('react.part_write_failed', { sha256: sha256.slice(0, 12), bytes: bytes.byteLength, err });
        observe.emit('react.part_write_failed', { sha256: sha256.slice(0, 12), bytes: bytes.byteLength, stack_hash: errorFields(err, PART_WRITE_ERROR).stack_hash });
        throw err;
      } finally {
        await fs.rm(temp, { force: true }).catch(() => undefined);
      }
      return reactPartLocalPath(sha256);
    },

    url(localPath) {
      const sha = reactPartSha(localPath);
      if (sha === null) throw new Error('Invalid react part path');
      return `media://r/${sha}`;
    },

    async text(localPath) {
      const bytes = await readReactPart(dir, localPath);
      if (bytes === null) throw new Error('React part not found');
      return new TextDecoder().decode(bytes);
    },

    async list() {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [];
        throw err;
      });
      const files = entries.filter((e) => e.isFile()).map((e) => e.name);
      return { parts: files.filter((n) => reactPartSha(n) === n), temps: files.filter((n) => TEMP_NAME.test(n)) };
    },

    async remove(name) {
      if (reactPartSha(name) !== name && !TEMP_NAME.test(name)) return;
      const file = path.join(dir, name);
      const stat = await fs.lstat(file).catch(() => null);
      if (!stat?.isFile()) return;
      await fs.unlink(file).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
    },
  };
}
