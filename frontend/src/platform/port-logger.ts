import type { LogFields, Logger } from './logger';

type Primitive = string | number | boolean | null;

/** What a worker posts to main for each log line; main parses it like any other untrusted input. */
export interface PortLogMessage {
  type: 'log';
  level: 'debug' | 'info' | 'warn' | 'error';
  event: string;
  fields: Record<string, Primitive>;
}

function toLogFields(fields: LogFields = {}): Record<string, Primitive> {
  const out: Record<string, Primitive> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[key] = value.slice(0, 500);
    else if (value instanceof Error) out[key] = `${value.name}: ${(value as NodeJS.ErrnoException).code ?? 'error'}`;
  }
  return out;
}

export function createPortLogger(post: (message: PortLogMessage) => void, base: LogFields = {}): Logger {
  const write = (level: PortLogMessage['level']) => (event: string, fields?: LogFields) =>
    post({ type: 'log', level, event: event.slice(0, 100), fields: toLogFields({ ...base, ...fields }) });
  return {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    child: (fields) => createPortLogger(post, { ...base, ...fields }),
  };
}
