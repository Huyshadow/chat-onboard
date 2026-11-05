import path from 'node:path';
import { createLogger, type Logger, type LogLevel, type LogSink } from '../../../platform/logger';

export interface AppLoggerDeps {
  logsDir: string;
  mkdir(dir: string, opts: { recursive: true }): Promise<unknown>;
  createFileSink(filePath: string): { sink: LogSink; close(): Promise<void> };
  stdoutSink: LogSink;
  stderr(message: string): void;
  level?: LogLevel;
}

export async function createAppLogger(deps: AppLoggerDeps): Promise<{ log: Logger; close(): Promise<void> }> {
  try {
    await deps.mkdir(deps.logsDir, { recursive: true });
    const file = deps.createFileSink(path.join(deps.logsDir, 'main.log'));
    return { log: createLogger([deps.stdoutSink, file.sink], { proc: 'main' }, undefined, deps.level), close: file.close };
  } catch (err) {
    deps.stderr(`deskflow: file logging disabled, cannot create ${deps.logsDir}: ${String(err)}\n`);
    return { log: createLogger([deps.stdoutSink], { proc: 'main' }, undefined, deps.level), close: async () => {} };
  }
}
