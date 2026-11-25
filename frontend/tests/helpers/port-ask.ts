import type { FromChat } from '../../src/chat/adapters/port/port-protocol';
import type { ChatRuntime } from '../../src/chat/runtime';
import type { ServedPort } from '../../src/platform/port-router';

const CHANNEL_FOR_OP: Record<string, string> = { newId: 'chat:newId', send: 'chat:send', markRead: 'chat:markRead', discard: 'chat:discard', retry: 'chat:retry' };

/** Sends an op the way a page does, over a renderer port, and files the answer in `posts` as the old host reply shape. */
export function createPortAsk(runtime: Pick<ChatRuntime, 'handle'>, posts: FromChat[], correlationId: string) {
  let onMessage: (raw: unknown) => void = () => undefined;
  let attached = false;
  return (requestId: string, op: Record<string, unknown>): void => {
    if (op['op'] === 'attach') {
      runtime.handle({ type: 'request', correlationId, requestId, op });
      return;
    }
    if (!attached) {
      attached = true;
      const port: ServedPort = {
        post: (m) => {
          const r = m as { id: string; result: { ok: boolean; data?: unknown; error?: { code: string } } };
          posts.push({ type: 'reply', requestId: r.id, ok: r.result.ok, ...(r.result.ok ? { data: r.result.data } : { code: r.result.error?.code }) } as unknown as FromChat);
        },
        onMessage: (l) => (onMessage = l),
        onClose: () => undefined,
        close: () => undefined,
      };
      runtime.handle({ type: 'rendererPort', portId: '99999999-0000-4000-8000-0000000000c9', windowId: 99 }, [port]);
    }
    const { op: name, ...payload } = op;
    // chat:newId takes no request body.
    onMessage({ id: requestId, channel: CHANNEL_FOR_OP[name as string], envelope: { correlationId, payload: name === 'newId' ? undefined : payload } });
  };
}
