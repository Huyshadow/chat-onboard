import { z } from 'zod';
import {
  RequestEnvelope,
  type AnyChannel,
  type ErrorCodeOf,
  type SenderRule,
  type RequestOut,
  type ResponseOut,
} from '../shared/ipc/contract';
import { IpcError, type FrameworkErrorCode, type IpcResult } from '../shared/ipc/errors';
import { pickFields, type LogFields, type Logger } from './logger';

export interface HandlerContext {
  correlationId: string;
  /** The calling page's webContents id, when the transport knows it. */
  senderId: number | null;
  signal: AbortSignal;
  log: Logger;
}

export type Handler<C extends AnyChannel> = (req: RequestOut<C>, ctx: HandlerContext) => Promise<ResponseOut<C>>;

export interface RouterDeps<E> {
  logger: Logger;
  /** Decides the channel's declared rule; a channel never reaches its handler on the router's say-so alone. */
  isTrustedSender(event: E, rule: SenderRule): boolean;
  validateResponses: boolean;
  senderIdOf?(event: E): number | null;
  newId?: () => string;
  now?: () => number;
  /** A signal that aborts with a TimeoutError after ms; injected where a test must not wait in real time. */
  timeoutSignal?(ms: number): AbortSignal;
}

export interface IpcMainLike<E> {
  handle(channel: string, listener: (event: E, ...args: unknown[]) => unknown): void;
}

const Uuid = z.uuid();

export function createInvokeHandler<C extends AnyChannel, E>(channel: C, handler: Handler<C>, deps: RouterDeps<E>) {
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const now = deps.now ?? (() => performance.now());
  type Result = IpcResult<ResponseOut<C>, ErrorCodeOf<C>>;
  type Code = ErrorCodeOf<C> | FrameworkErrorCode;

  return async (event: E, raw: unknown): Promise<Result> => {
    const started = now();
    const envelope = RequestEnvelope.safeParse(raw);
    const correlationId =
      envelope.success && Uuid.safeParse(envelope.data.correlationId).success ? envelope.data.correlationId : newId();
    const log = deps.logger.child({ channel: channel.name, correlationId });

    const fail = (code: Code, message: string, retryable = false): Result => ({
      ok: false,
      error: { code, message, retryable },
      correlationId,
    });
    const finish = (result: Result, fields: LogFields = {}): Result => {
      log.debug('ipc.call', {
        ...fields,
        durationMs: Math.round(now() - started),
        ok: result.ok,
        ...(result.ok ? {} : { code: result.error.code }),
      });
      return result;
    };

    if (!checkSender(deps, event, channel.sender, log)) return finish(fail('E_FORBIDDEN', 'Sender not allowed'));
    if (!envelope.success) {
      return finish(fail('E_VALIDATION', 'Malformed request envelope'), { issues: issuesOf(envelope.error) });
    }

    const parsed = channel.request.safeParse(envelope.data.payload);
    if (!parsed.success) return finish(fail('E_VALIDATION', 'Invalid request'), { issues: issuesOf(parsed.error) });

    const fields = pickFields(parsed.data, channel.log);
    const signal = deps.timeoutSignal ? deps.timeoutSignal(channel.timeoutMs) : AbortSignal.timeout(channel.timeoutMs);

    try {
      const data = await raceAbort(handler(parsed.data as RequestOut<C>, { correlationId, senderId: deps.senderIdOf?.(event) ?? null, signal, log }), signal);
      if (deps.validateResponses) {
        const checked = channel.response.safeParse(data);
        if (!checked.success) {
          log.error('ipc.response_invalid', { issues: issuesOf(checked.error) });
          return finish(fail('E_INTERNAL', 'Internal error'), fields);
        }
      }
      return finish({ ok: true, data, correlationId }, fields);
    } catch (err) {
      if (signal.aborted && isTimeout(signal.reason)) {
        return finish(fail('E_TIMEOUT', `Timed out after ${channel.timeoutMs}ms`, true), fields);
      }
      if (err instanceof IpcError && ((channel.errors as readonly string[]).includes(err.code) || err.code === 'E_FORBIDDEN')) {
        return finish(fail(err.code as Code, err.message, err.retryable), fields);
      }
      log.error(err instanceof IpcError ? 'ipc.undeclared_error' : 'ipc.handler_failed', { err });
      return finish(fail('E_INTERNAL', 'Internal error'), fields);
    }
  };
}

export function registerChannel<C extends AnyChannel, E>(
  ipc: IpcMainLike<E>,
  channel: C,
  handler: Handler<C>,
  deps: RouterDeps<E>,
): void {
  const invoke = createInvokeHandler(channel, handler, deps);
  ipc.handle(channel.name, (event, raw) => invoke(event, raw));
}

function checkSender<E>(deps: RouterDeps<E>, event: E, rule: SenderRule, log: Logger): boolean {
  try {
    return deps.isTrustedSender(event, rule);
  } catch (err) {
    log.error('ipc.sender_check_failed', { err });
    return false;
  }
}

function issuesOf(error: z.ZodError): { path: string; code: string }[] {
  return error.issues.map((issue) => ({ path: issue.path.map(String).join('.'), code: issue.code }));
}

function isTimeout(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'TimeoutError';
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
