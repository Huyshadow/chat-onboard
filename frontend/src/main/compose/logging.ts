import { mkdir } from 'node:fs/promises';
import { app } from 'electron';
import { type Logger, parseLogLevel } from '../../platform/logger';
import { createAppLogger } from '../adapters/logging/app-logger';
import { createFileSink, stdoutSink } from '../adapters/logging/sinks';

export async function composeLogging(): Promise<{ log: Logger; dispose(): Promise<void> }> {
  app.setAppLogsPath();
  const { log, close } = await createAppLogger({
    logsDir: app.getPath('logs'),
    mkdir,
    createFileSink: (filePath) => createFileSink(filePath),
    stdoutSink,
    stderr: (message) => process.stderr.write(message),
    level: parseLogLevel(process.env.DESKFLOW_LOG_LEVEL),
  });
  // The indexer and chat hosts restart their own workers; this line is for the GPU and the rest.
  app.on('child-process-gone', (_event, details) => {
    log.warn('app.child_process_gone', { type: details.type, reason: details.reason, name: details.name ?? null });
  });
  return { log, dispose: close };
}
