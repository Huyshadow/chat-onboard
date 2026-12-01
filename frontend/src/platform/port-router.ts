import { z } from 'zod';
import type { AnyChannel } from '../shared/ipc/contract';
import { MAX_PORT_PENDING, PortRequest, type PortReply } from '../shared/ipc/port-frame';
import { createInvokeHandler, type Handler, type HandlerContext, type RouterDeps } from './router';
import type { Logger } from './logger';

/** One end of a MessagePort, as the serving process sees it. */
export interface ServedPort {
  post(message: PortReply): void;
  onMessage(listener: (raw: unknown) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

/** The shape Electron's MessagePortMain has; named structurally so this module stays Electron-free. */
export interface MessagePortMainLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  start(): void;
  close(): void;
}

export function servedPort(port: MessagePortMainLike): ServedPort {
  return {
    post: (message) => port.postMessage(message),
    onMessage: (listener) => {
      port.on('message', (event) => listener(event.data));
      port.start();
    },
    onClose: (listener) => port.on('close', listener),
    close: () => port.close(),
  };
}

export interface PortRouterDeps {
  log: Logger;
  channels: readonly AnyChannel[];
  /** Answers one channel's request; throw IpcError for a declared code, anything else becomes `busy`. */
  handle(channel: AnyChannel, req: unknown, ctx: HandlerContext, portId: string): Promise<unknown>;
  /** Serialises work behind the owner's other work; default runs inline. */
  enqueue?<T>(work: () => Promise<T>): Promise<T>;
  /** The retryable answer a caller gets when the owner cannot respond. */
  busy: { code: string; message: string };
  timeoutSignal?(ms: number): AbortSignal;
  maxPending?: number;
}

export interface PortRouter {
  /** An owner-supplied lifetime cancels work when the attached capability closes. */
  attach(port: ServedPort, portId: string, peerId: number, lifetime?: AbortSignal): void;
}

interface PortQueue {
  queued: number;
}

type Invoke = (event: null, raw: unknown) => Promise<unknown>;

const Uuid = z.uuid();

export function createPortRouter(deps: PortRouterDeps): PortRouter {
  const maxPending = deps.maxPending ?? MAX_PORT_PENDING;
  const enqueue = deps.enqueue ?? ((work) => work());
  // Holding the port is the capability: the broker checked the peer before it handed the channel out. Everything
  // else is the IPC router's own work, run here so both paths validate, time out and log identically.
  const routerDeps: RouterDeps<null> = {
    logger: deps.log.child({ via: 'port' }),
    validateResponses: true,
    isTrustedSender: () => true,
    ...(deps.timeoutSignal && { timeoutSignal: deps.timeoutSignal }),
  };
  const correlationIdOf = (envelope: unknown) => {
    const cid = (envelope as { correlationId?: unknown } | null)?.correlationId;
    return Uuid.safeParse(cid).success ? (cid as string) : crypto.randomUUID();
  };
  const refusal = (envelope: unknown, error: { code: string; message: string; retryable: boolean }) => ({
    ok: false,
    error,
    correlationId: correlationIdOf(envelope),
  });
  const busyError = { ...deps.busy, retryable: true };
  // One live port per peer. A peer that asks again (a reload, or a page opening ports in a loop) retires its
  // previous port: it answers what it already took and refuses anything new.
  const liveByPeer = new Map<number, () => void>();

  // The cap counts work still queued, not calls still open: the router gives up at the channel timeout, but the
  // work it queued would still run, and a peer could keep adding more.
  function viaQueue(channel: AnyChannel, q: PortQueue, portId: string, lifetime?: AbortSignal): Handler<AnyChannel> {
    return (req, ctx) => {
      const context = lifetime ? { ...ctx, signal: AbortSignal.any([ctx.signal, lifetime]) } : ctx;
      q.queued += 1;
      return enqueue(async () => {
        try {
          if (context.signal.aborted) throw context.signal.reason;
          return await deps.handle(channel, req, context, portId);
        } finally {
          q.queued -= 1;
        }
      });
    };
  }

  return {
    attach(port, portId, peerId, lifetime) {
      const plog = deps.log.child({ portId, peerId });
      const q: PortQueue = { queued: 0 };
      const invokers = new Map<string, Invoke>(
        deps.channels.map((channel) => [channel.name, createInvokeHandler(channel, viaQueue(channel, q, portId, lifetime), routerDeps) as Invoke]),
      );
      let open = true;
      let retired = false;

      function reply(id: string, result: unknown) {
        if (!open) return;
        try {
          port.post({ id, result });
        } catch (err) {
          open = false;
          // A DOM port gives its other end no close event; the caller drops it after its calls time out.
          port.close();
          plog.warn('port.post_failed', { err });
        }
      }

      const retire = () => {
        retired = true;
        plog.info('port.retired');
      };
      port.onClose(() => {
        if (liveByPeer.get(peerId) === retire) liveByPeer.delete(peerId);
        if (!open) return;
        open = false;
        plog.info('port.closed');
      });
      port.onMessage((raw) => {
        const parsed = PortRequest.safeParse(raw);
        if (!parsed.success) {
          plog.warn('port.bad_message');
          return;
        }
        const { id, channel, envelope } = parsed.data;
        const invoke = invokers.get(channel);
        if (!invoke) {
          reply(id, refusal(envelope, { code: 'E_VALIDATION', message: 'Unknown channel', retryable: false }));
          return;
        }
        if (retired || q.queued >= maxPending) {
          reply(id, refusal(envelope, busyError));
          return;
        }
        void invoke(null, envelope).then((raw) => {
          const result = raw as { ok: boolean; error?: { code: string }; correlationId: string };
          if (!result.ok && (result.error?.code === 'E_TIMEOUT' || result.error?.code === 'E_INTERNAL')) {
            if (result.error.code === 'E_TIMEOUT') plog.warn('port.request_timeout', { channel, correlationId: result.correlationId });
            reply(id, { ...result, error: busyError });
            return;
          }
          reply(id, result);
        });
      });
      liveByPeer.get(peerId)?.();
      liveByPeer.set(peerId, retire);
      plog.info('port.attached');
    },
  };
}
