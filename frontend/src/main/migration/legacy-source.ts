import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createEmitter } from '../../platform/emitter';
import type { Logger } from '../../platform/logger';
import { createPortRouter, type ServedPort } from '../../platform/port-router';
import { IpcError } from '../../shared/ipc/errors';
import { LEGACY_CHANNELS } from '../../shared/ipc/migrate';
import { legacyConvId } from '../../shared/legacy-chat';
import { MAX_LEGACY_LINE, MAX_LEGACY_STATE_BYTES, MIGRATE_BATCH } from '../../shared/limits';

export interface LegacyProgress {
  done: number;
  total: number;
}

export interface LegacySource {
  attach(port: ServedPort): void;
  progress(): LegacyProgress;
  onProgress(listener: (p: LegacyProgress) => void): () => void;
  /** Fires whenever the window asks for something or reports progress; a silent window is a stalled one. */
  onActivity(listener: () => void): () => void;
  close(): void;
}

type Batch = { kind: 'lines'; convId: number; lines: string[]; total: number } | { kind: 'state'; envelope: unknown } | { kind: 'end' };

/**
 * Splits the file on newlines without ever holding more than one chunk past the cap: readline would buffer a
 * multi-GB line whole before anyone could refuse it. A line over MAX_LEGACY_LINE comes out cut to the cap plus
 * one character, so the caller counts and drops it like any other oversized line.
 */
export async function* readLegacyLines(file: string): AsyncGenerator<string> {
  const input = createReadStream(file, { encoding: 'utf8' });
  let carry = '';
  let dropping = false;
  const finish = () => {
    const line = carry.endsWith('\r') ? carry.slice(0, -1) : carry;
    carry = '';
    dropping = false;
    return line;
  };
  try {
    for await (const chunk of input as AsyncIterable<string>) {
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf('\n', start);
        if (!dropping) {
          carry += nl === -1 ? chunk.slice(start) : chunk.slice(start, nl);
          if (carry.length > MAX_LEGACY_LINE) {
            carry = carry.slice(0, MAX_LEGACY_LINE + 1);
            dropping = true;
          }
        }
        if (nl === -1) break;
        yield finish();
        start = nl + 1;
      }
    }
    if (carry !== '') yield finish();
  } finally {
    input.destroy();
  }
}

export function createLegacySource(opts: { dir: string; log: Logger; readLines?: (file: string) => AsyncIterable<string> }): LegacySource {
  const { dir, log } = opts;
  const readLines = opts.readLines ?? readLegacyLines;
  const warnedNotFile = new Set<string>();
  const emitter = createEmitter<LegacyProgress>((err) => log.warn('legacy.progress_listener_failed', { err }));
  const activity = createEmitter<void>((err) => log.warn('legacy.activity_listener_failed', { err }));
  let current: LegacyProgress = { done: 0, total: 0 };
  let totalPromise: Promise<number> | null = null;
  let iterator: AsyncGenerator<Batch> | null = null;
  let served: ServedPort | null = null;

  const keep = (line: string) => line.trim() !== '' && line.length <= MAX_LEGACY_LINE;

  async function regularFile(name: string): Promise<boolean> {
    const info = await lstat(join(dir, name));
    if (info.isFile()) return true;
    if (!warnedNotFile.has(name)) {
      warnedNotFile.add(name);
      log.warn('legacy.not_a_file', { name });
    }
    return false;
  }

  async function convFiles(): Promise<{ id: number; file: string }[]> {
    const found: { id: number; file: string }[] = [];
    for (const name of await readdir(dir)) {
      const id = legacyConvId(name);
      if (id !== null && (await regularFile(name))) found.push({ id, file: join(dir, name) });
    }
    return found.sort((a, b) => a.id - b.id);
  }

  async function countTotal(): Promise<number> {
    let total = 0;
    for (const { file } of await convFiles()) {
      for await (const line of readLines(file)) {
        if (!keep(line)) continue;
        total += 1;
        if (total % MIGRATE_BATCH === 0) activity.emit();
      }
    }
    current = { ...current, total };
    return total;
  }

  async function readState(): Promise<unknown> {
    const file = join(dir, 'state.json');
    try {
      const info = await lstat(file);
      if (!info.isFile()) {
        log.warn('legacy.state_unreadable', { reason: 'not_a_file' });
        return null;
      }
      if (info.size > MAX_LEGACY_STATE_BYTES) {
        log.warn('legacy.state_unreadable', { reason: 'too_large', size: info.size });
        return null;
      }
      return JSON.parse(await readFile(file, 'utf8')) as unknown;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('legacy.state_unreadable', { reason: err instanceof SyntaxError ? 'parse' : 'read' });
      return null;
    }
  }

  async function* batches(total: Promise<number>): AsyncGenerator<Batch> {
    for (const { id, file } of await convFiles()) {
      let lines: string[] = [];
      let tooLong = 0;
      for await (const line of readLines(file)) {
        if (line.length > MAX_LEGACY_LINE) tooLong += 1;
        if (!keep(line)) continue;
        lines.push(line);
        if (lines.length === MIGRATE_BATCH) {
          yield { kind: 'lines', convId: id, lines, total: await total };
          lines = [];
        }
      }
      if (tooLong > 0) log.warn('legacy.line_too_long', { convId: id, count: tooLong });
      if (lines.length > 0) yield { kind: 'lines', convId: id, lines, total: await total };
    }
    yield { kind: 'state', envelope: await readState() };
    for (;;) yield { kind: 'end' };
  }

  const unreadable = (retryable: boolean) => new IpcError('E_LEGACY_UNREADABLE', 'The old chat store could not be read', retryable);

  function serve(port: ServedPort, mine: AsyncGenerator<Batch>) {
    let chain: Promise<unknown> = Promise.resolve();
    const router = createPortRouter({
      log,
      channels: LEGACY_CHANNELS,
      busy: { code: 'E_LEGACY_UNREADABLE', message: 'The old chat store could not be read' },
      handle: async (channel, req) => {
        activity.emit();
        if (channel.name === 'legacy:progress') {
          current = req as LegacyProgress;
          emitter.emit(current);
          return { ok: true };
        }
        const run = chain.then(async () => {
          if (iterator !== mine) throw unreadable(true);
          let step: IteratorResult<Batch>;
          try {
            step = await mine.next();
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            log.warn('legacy.read_failed', { code: typeof code === 'string' ? code : 'unknown' });
            throw unreadable(false);
          }
          if (step.done) throw unreadable(false);
          activity.emit();
          return step.value;
        });
        chain = run.catch(() => undefined);
        return run;
      },
    });
    router.attach(port, crypto.randomUUID(), 0);
  }

  return {
    attach(port) {
      void iterator?.return(undefined);
      served?.close();
      if (!totalPromise) {
        const counting = countTotal();
        totalPromise = counting;
        counting.catch(() => {
          if (totalPromise === counting) totalPromise = null;
        });
      }
      const mine = batches(totalPromise);
      iterator = mine;
      served = port;
      serve(port, mine);
    },
    progress: () => current,
    onProgress: (listener) => emitter.on(listener),
    onActivity: activity.on,
    close() {
      void iterator?.return(undefined);
      iterator = null;
      emitter.clear();
      activity.clear();
      served?.close();
      served = null;
    },
  };
}
