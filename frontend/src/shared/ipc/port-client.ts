import type { AnyChannel, ResultOf } from './contract';
import { PortReply, portResultSchema, PORT_TIMEOUT_MARGIN_MS, PORT_WAIT_MS, type PortRequest } from './port-frame';

/** The DOM MessagePort surface the preload uses; Node's worker_threads port has the same shape, for tests. */
export interface PortEnd {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  start(): void;
  close(): void;
}

const MAX_SILENT_CALLS = 2;

export interface PortClientOptions {
  /** Asks main for a port; resolves false only when the ask itself failed (true even if none is attached yet). */
  requestPort(): Promise<boolean>;
  /** The retryable code every channel this client carries declares. */
  unavailable: { code: string; message: string };
  /** How long a call waits for a port before answering unavailable. */
  waitMs?: number;
  newId?: () => string;
  timeoutFor?: (channel: AnyChannel) => number;
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface PortClient {
  attach(port: PortEnd): void;
  detach(): void;
  /** Terminal: detaches, and every later call answers `unavailable` at once instead of waiting for a port. */
  close(): void;
  /** Never null: without a port the call waits up to waitMs for one, then answers `unavailable`. */
  call<C extends AnyChannel>(channel: C, payload: unknown, correlationId: string): Promise<ResultOf<C>>;
}

interface Waiting {
  port: PortEnd;
  channel: AnyChannel;
  correlationId: string;
  cancel(): void;
  resolve(result: unknown): void;
}

interface Queued {
  channel: AnyChannel;
  payload: unknown;
  correlationId: string;
  cancel(): void;
  resolve(result: unknown): void;
}

const realSchedule = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export function createPortClient(opts: PortClientOptions): PortClient {
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const timeoutFor = opts.timeoutFor ?? ((channel: AnyChannel) => channel.timeoutMs + PORT_TIMEOUT_MARGIN_MS);
  const schedule = opts.schedule ?? realSchedule;
  const waitMs = opts.waitMs ?? PORT_WAIT_MS;
  let port: PortEnd | null = null;
  // Replaced ports that still owe answers: calls already on them may have run, so they finish there.
  const draining = new Set<PortEnd>();
  let asked = false;
  let closed = false;
  const waiting = new Map<string, Waiting>();
  const queued = new Set<Queued>();
  // DOM ports have no reliable close event, so a dead port shows only as calls that never come back.
  let silent = 0;

  const unavailable = (correlationId: string) => ({
    ok: false as const,
    error: { ...opts.unavailable, retryable: true },
    correlationId,
  });

  function owes(p: PortEnd): boolean {
    for (const w of waiting.values()) if (w.port === p) return true;
    return false;
  }

  function settle(id: string, result: unknown) {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    w.cancel();
    w.resolve(result);
    if (draining.has(w.port) && !owes(w.port)) {
      draining.delete(w.port);
      w.port.close();
    }
  }

  function onMessage(from: PortEnd, raw: unknown) {
    if (from !== port && !draining.has(from)) return;
    const reply = PortReply.safeParse(raw);
    if (!reply.success) return;
    const w = waiting.get(reply.data.id);
    if (!w || w.port !== from) return;
    // Main checked the serving process's answers before they reached the page; on this path the check is here.
    const checked = portResultSchema(w.channel).safeParse(reply.data.result);
    const ok = checked.success && checked.data.correlationId === w.correlationId;
    if (from === port) silent = 0;
    settle(reply.data.id, ok ? checked.data : unavailable(w.correlationId));
  }

  function timedOut(id: string) {
    const w = waiting.get(id);
    if (!w) return;
    settle(id, unavailable(w.correlationId));
    if (w.port !== port || ++silent < MAX_SILENT_CALLS) return;
    dropPort(w.port);
  }

  function dropPort(dead: PortEnd) {
    if (dead === port) {
      port = null;
      asked = false;
    }
    for (const [other, o] of [...waiting]) if (o.port === dead) settle(other, unavailable(o.correlationId));
    dead.close();
  }

  function ask() {
    if (asked) return;
    asked = true;
    opts.requestPort().then(
      (ok) => {
        if (!ok) asked = false;
      },
      () => {
        asked = false;
      },
    );
  }

  function send(via: PortEnd, channel: AnyChannel, payload: unknown, correlationId: string, resolve: (result: unknown) => void) {
    const id = newId();
    const request: PortRequest = { id, channel: channel.name, envelope: { correlationId, payload } };
    const cancel = schedule(() => timedOut(id), timeoutFor(channel));
    waiting.set(id, { port: via, channel, correlationId, cancel, resolve });
    try {
      via.postMessage(request);
    } catch {
      settle(id, unavailable(correlationId));
      dropPort(via);
    }
  }

  function failQueued() {
    for (const q of [...queued]) {
      queued.delete(q);
      q.cancel();
      q.resolve(unavailable(q.correlationId));
    }
  }

  return {
    attach(next) {
      if (port) {
        if (owes(port)) draining.add(port);
        else port.close();
      }
      port = next;
      asked = true;
      silent = 0;
      next.addEventListener('message', (event) => onMessage(next, event.data));
      next.start();
      for (const q of [...queued]) {
        if (port !== next) break;
        queued.delete(q);
        q.cancel();
        send(next, q.channel, q.payload, q.correlationId, q.resolve);
      }
    },

    detach() {
      failQueued();
      for (const [id, w] of [...waiting]) settle(id, unavailable(w.correlationId));
      for (const p of draining) p.close();
      draining.clear();
      port?.close();
      port = null;
    },

    close() {
      this.detach();
      closed = true;
    },

    call(channel, payload, correlationId) {
      const result = new Promise<unknown>((resolve) => {
        if (closed) {
          resolve(unavailable(correlationId));
          return;
        }
        if (port) {
          send(port, channel, payload, correlationId, resolve);
          return;
        }
        ask();
        const entry: Queued = {
          channel,
          payload,
          correlationId,
          cancel: () => undefined,
          resolve,
        };
        entry.cancel = schedule(() => {
          queued.delete(entry);
          resolve(unavailable(correlationId));
        }, waitMs);
        queued.add(entry);
      });
      return result as Promise<ResultOf<typeof channel>>;
    },
  };
}
