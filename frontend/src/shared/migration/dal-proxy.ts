import { PortReply, PortRequest } from '../ipc/port-frame';
import type { PortEnd } from '../ipc/port-client';

export type ProxyEnd = PortEnd & { onClose?(listener: () => void): void };

type Log = (event: string, fields: Record<string, string | number>) => void;

interface Pending {
  down: ProxyEnd;
  id: string;
  correlationId: string;
}

const unavailable = (correlationId: string) => ({
  ok: false,
  error: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding', retryable: true },
  correlationId,
});

function correlationOf(envelope: unknown): string {
  if (typeof envelope === 'object' && envelope !== null && 'correlationId' in envelope && typeof envelope.correlationId === 'string') return envelope.correlationId.slice(0, 64);
  return '';
}

export function createDalProxy(deps: { upstream: ProxyEnd; log?: Log }): { serve(downstream: ProxyEnd): void; close(): void } {
  const log: Log = deps.log ?? (() => undefined);
  const pending = new Map<string, Pending>();
  const downstreams = new Set<ProxyEnd>();
  let upstreamOpen = true;

  function reply(down: ProxyEnd, id: string, result: unknown) {
    try {
      down.postMessage({ id, result });
    } catch {
      log('dal_proxy.post_failed', {});
    }
  }

  function failAll() {
    for (const [upId, p] of [...pending]) {
      pending.delete(upId);
      reply(p.down, p.id, unavailable(p.correlationId));
    }
  }

  deps.upstream.addEventListener('message', (event) => {
    const parsed = PortReply.safeParse(event.data);
    if (!parsed.success) {
      log('dal_proxy.bad_reply', {});
      return;
    }
    const p = pending.get(parsed.data.id);
    if (!p) return;
    pending.delete(parsed.data.id);
    reply(p.down, p.id, parsed.data.result);
  });
  deps.upstream.start();
  deps.upstream.onClose?.(() => {
    upstreamOpen = false;
    failAll();
  });

  function drop(down: ProxyEnd) {
    downstreams.delete(down);
    for (const [upId, p] of [...pending]) if (p.down === down) pending.delete(upId);
  }

  return {
    serve(down) {
      downstreams.add(down);
      down.addEventListener('message', (event) => {
        const parsed = PortRequest.safeParse(event.data);
        if (!parsed.success) {
          log('dal_proxy.bad_frame', {});
          return;
        }
        const correlationId = correlationOf(parsed.data.envelope);
        if (!upstreamOpen) {
          reply(down, parsed.data.id, unavailable(correlationId));
          return;
        }
        const upId = crypto.randomUUID();
        pending.set(upId, { down, id: parsed.data.id, correlationId });
        try {
          deps.upstream.postMessage({ ...parsed.data, id: upId });
        } catch {
          pending.delete(upId);
          reply(down, parsed.data.id, unavailable(correlationId));
        }
      });
      down.onClose?.(() => drop(down));
      down.start();
    },
    close() {
      upstreamOpen = false;
      failAll();
      for (const down of downstreams) down.close();
      downstreams.clear();
      deps.upstream.close();
    },
  };
}
