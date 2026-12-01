import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function lockOwner(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid database lock owner');
    return pid;
  } catch (error) {
    if (code(error) === 'ENOENT') return undefined;
    throw error;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (code(error) === 'ESRCH') return false;
    if (code(error) === 'EPERM') return true;
    throw error;
  }
}

function tryLink(path: string, source: string): boolean {
  try {
    linkSync(source, path);
    return true;
  } catch (error) {
    if (code(error) === 'EEXIST') return false;
    throw error;
  }
}

function unlink(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error;
  }
}

function acquire(path: string, source: string): boolean {
  if (tryLink(path, source)) return true;
  const owner = lockOwner(path);
  if (owner === undefined) return tryLink(path, source);
  if (alive(owner)) return false;
  // Only one reaper may remove this stale lock. Recheck under that guard in case the owner changed.
  const reclaim = path + '.reclaim';
  if (!acquire(reclaim, source)) return false;
  try {
    const current = lockOwner(path);
    if (current !== undefined) {
      if (current !== owner || alive(current)) return false;
      unlink(path);
    }
    return tryLink(path, source);
  } finally {
    unlink(reclaim);
  }
}

/** Publish an O_EXCL PID file atomically; a waiter never observes a half-written owner record. */
export function tryLockDatabase(file: string): (() => void) | undefined {
  if (file === ':memory:') return () => {};
  const path = file + '.lock';
  const owner = lockOwner(path);
  if (owner !== undefined && alive(owner)) return undefined;
  const source = path + '.' + randomUUID();
  writeFileSync(source, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    if (!acquire(path, source)) return undefined;
    return () => unlink(path);
  } finally {
    unlink(source);
  }
}
