export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;
export type LogSink = (line: string) => void;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export function parseLogLevel(raw: string | undefined): LogLevel {
  const level = raw?.toLowerCase();
  return level === 'debug' || level === 'info' || level === 'warn' || level === 'error' ? level : 'info';
}

export function createLogger(
  sinks: readonly LogSink[],
  base: LogFields = {},
  now: () => Date = () => new Date(),
  minLevel: LogLevel = 'debug',
): Logger {
  const write = (level: LogLevel, event: string, fields: LogFields = {}) => {
    if (RANK[level] < RANK[minLevel]) return;
    const ts = now().toISOString();
    const line = serialize({ ...base, ...fields, ts, level, event }, { ts, level, event });
    for (const sink of sinks) {
      try {
        sink(line);
      } catch {
        // A broken sink (e.g. EPIPE on a closed stdout) must not crash the caller or starve the other sinks.
      }
    }
  };
  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
    child: (fields) => createLogger(sinks, { ...base, ...fields }, now, minLevel),
  };
}

export interface WorkerLogLine {
  level: LogLevel;
  event: string;
  fields: LogFields;
}

/** Writes a line a child process sent over its port, under that process's name. */
export function relayWorkerLog(log: Logger, proc: string, line: WorkerLogLine): void {
  // Fields are spread over the base, so a worker that sent its own `proc` could pass its lines off as main's.
  const { proc: _claimed, ...fields } = line.fields;
  log.child({ proc })[line.level](line.event, fields);
}

export function pickFields(source: unknown, allow: readonly string[]): LogFields {
  if (typeof source !== 'object' || source === null) return {};
  const out: LogFields = {};
  for (const key of allow) {
    if (Object.hasOwn(source, key)) out[key] = (source as Record<string, unknown>)[key];
  }
  return out;
}

function serialize(record: LogFields, header: { ts: string; level: LogLevel; event: string }): string {
  try {
    const { ts, level, event, ...rest } = record;
    return JSON.stringify({ ts, level, event, ...rest }, errorReplacer);
  } catch {
    return JSON.stringify({ ...header, logError: 'unserializable fields' });
  }
}

// Logs get pasted into bug reports. Node errors carry absolute paths (path, dest, cmd, stderr, the message
// itself) and stack frames name the install directory, so only the fields that say what failed are kept,
// and frames keep their function, file name and line but lose the directories.
function errorReplacer(_key: string, value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  const { cause } = value;
  const { code, syscall, cmd } = value as Error & { code?: unknown; syscall?: unknown; cmd?: unknown };
  const frames = stackFrames(value.stack);
  return {
    name: value.name,
    ...((typeof code === 'string' || typeof code === 'number') && { code }),
    ...(typeof syscall === 'string' && { syscall }),
    message: stripPaths(typeof cmd === 'string' ? value.message.replaceAll(cmd, '<cmd>') : value.message),
    ...(frames.length > 0 && { stack: frames }),
    ...(cause !== undefined && { cause }),
  };
}

const MAX_FRAMES = 8;

function stackFrames(stack: string | undefined): string[] {
  if (!stack) return [];
  return stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, MAX_FRAMES)
    .map((line) => line.replace(/(?:[A-Za-z]:[\\/]|file:\/\/\/?|\/)(?:[^\s():]*[\\/])?(?=[^\s()\\/:]+:\d)/g, '<path>/'));
}

function stripPaths(message: string): string {
  const firstLine = message.split('\n', 1)[0]!;
  return firstLine
    .replace(/(['"`])(?:\/|[A-Za-z]:[\\/]|\\\\)[^'"`]*\1/g, '$1<path>$1')
    .replace(/(?<![\w<])(?:[A-Za-z]:[\\/]|\/)[^\s'"`]+/g, '<path>');
}
