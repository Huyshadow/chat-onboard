import type { DalPortEnd } from '../../src/chat/runtime';

export const DAL_PORT_ID = '99999999-0000-4000-8000-0000000000d1';

export function fakeDalPort() {
  let closeListener: () => void = () => undefined;
  const posted: unknown[] = [];
  let closed = false;
  const end: DalPortEnd = {
    postMessage: (m) => void posted.push(m),
    addEventListener: () => undefined,
    start: () => undefined,
    close: () => void (closed = true),
    onClose: (l) => void (closeListener = l),
  };
  return { end, posted, isClosed: () => closed, drop: () => closeListener() };
}
