import { chmodSync, createWriteStream, renameSync, rmSync, statSync, type WriteStream } from 'node:fs';
import type { LogSink } from '../../../platform/logger';

export const stdoutSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

export interface FileSinkOptions {
  maxBytes: number;
  files: number;
  highWaterBytes: number;
}

const DEFAULTS: FileSinkOptions = { maxBytes: 5 * 1024 * 1024, files: 3, highWaterBytes: 1024 * 1024 };

export function createFileSink(
  filePath: string,
  onError: (err: Error) => void = (err) => process.stderr.write(`deskflow log sink error: ${err.message}\n`),
  options: Partial<FileSinkOptions> = {},
): { sink: LogSink; close(): Promise<void> } {
  const { maxBytes, files, highWaterBytes } = { ...DEFAULTS, ...options };
  let failed = false;
  let stream = open();
  let size = sizeOf(filePath);
  let rotation: Promise<void> | null = null;
  let queue: string[] = [];
  let queuedBytes = 0;
  let dropped = 0;

  function open(): WriteStream {
    const next = createWriteStream(filePath, { flags: 'a', mode: 0o600 });
    next.on('error', fail);
    // The mode only applies when the file is created; a log left by an older build is 0644.
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Missing: the stream creates it asynchronously, with the mode above.
    }
    return next;
  }

  function fail(err: Error): void {
    if (failed) return;
    failed = true;
    onError(err);
  }

  function rotate(): Promise<void> {
    const old = stream;
    return new Promise<void>((resolve) => {
      old.once('close', () => {
        try {
          rmSync(`${filePath}.${files - 1}`, { force: true });
          for (let i = files - 2; i >= 1; i--) renameIfPresent(`${filePath}.${i}`, `${filePath}.${i + 1}`);
          renameIfPresent(filePath, `${filePath}.1`);
          stream = open();
          size = 0;
          const pending = queue;
          queue = [];
          queuedBytes = 0;
          rotation = null;
          for (const data of pending) write(data);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
        resolve();
      });
      old.end();
    });
  }

  function append(data: string): void {
    if (dropped > 0) {
      const notice = `${JSON.stringify({ ts: new Date().toISOString(), level: 'warn', event: 'log.dropped', count: dropped })}\n`;
      dropped = 0;
      stream.write(notice);
      size += Buffer.byteLength(notice);
    }
    stream.write(data);
    size += Buffer.byteLength(data);
  }

  function write(data: string): void {
    if (failed) return;
    const bytes = Buffer.byteLength(data);
    if (rotation) {
      if (queuedBytes + bytes > highWaterBytes) dropped++;
      else {
        queue.push(data);
        queuedBytes += bytes;
      }
      return;
    }
    if (stream.writableLength > highWaterBytes) {
      dropped++;
      return;
    }
    if (size > 0 && size + bytes > maxBytes) {
      queue.push(data);
      queuedBytes += bytes;
      rotation = rotate();
      return;
    }
    append(data);
  }

  return {
    sink: (line) => write(`${line}\n`),
    close: async () => {
      while (rotation) await rotation;
      await new Promise<void>((resolve) => {
        if (stream.destroyed) return resolve();
        stream.once('close', () => resolve());
        stream.end();
      });
    },
  };
}

function sizeOf(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function renameIfPresent(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
