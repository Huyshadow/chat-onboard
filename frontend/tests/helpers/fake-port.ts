import type { ServedPort } from '../../src/platform/port-router';

export interface FakePortReply {
  id: string;
  result: Record<string, unknown>;
}

export const DEFAULT_CID = '99999999-0000-4000-8000-000000000001';

export function fakePort(opts: { failPost?: boolean } = {}) {
  const replies: FakePortReply[] = [];
  // A real MessagePortMain drops a post to a closed port without a word, so the fake records it instead of throwing.
  const afterClose: unknown[] = [];
  let onMsg: (raw: unknown) => void = () => undefined;
  let onClose: () => void = () => undefined;
  let closed = false;
  let closedByServer = false;
  const port: ServedPort = {
    post: (m) => {
      if (opts.failPost) throw new Error('render frame was disposed');
      if (closed) afterClose.push(m);
      else replies.push(m as FakePortReply);
    },
    onMessage: (l) => (onMsg = l),
    onClose: (l) => (onClose = l),
    close: () => {
      closed = true;
      closedByServer = true;
    },
  };
  return {
    port,
    replies,
    afterClose,
    closedByServer: () => closedByServer,
    request: (id: string, channel: string, payload: unknown, correlationId = DEFAULT_CID) => onMsg({ id, channel, envelope: { correlationId, payload } }),
    raw: (m: unknown) => onMsg(m),
    pageGone: () => {
      closed = true;
      onClose();
    },
  };
}
