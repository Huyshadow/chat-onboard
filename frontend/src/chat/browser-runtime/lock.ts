import { createBlobSourceRegistry } from '../adapters/storage/blob-source-registry';
import { become } from './become';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';
import { lose } from './tenure';

const isAbort = (err: unknown) => typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';

export function acquire(rt: RuntimeContext, steal: boolean) {
  if (!rt.state.identity || rt.state.holding || rt.state.acquiring) return;
  const { user, server } = rt.state.identity;
  rt.state.acquiring = true;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const h: Holding = {
    user, server, release: () => release(), device: null, closing: false, sources: createBlobSourceRegistry(), store: null, preopened: null, unwatchStore: null,
    resources: null, application: null, convs: new Map(), dirty: new Set(), cancelDelta: null, deltaRunning: false, reactDirty: new Map(), reactLast: new Map(), unreadPosted: null, unread: new Map(), conn: { state: 'connecting', node: null },
    stills: new Set(), reactPosts: Promise.resolve(),
    receipts: rt.state.shownConv === null ? null : { convId: rt.state.shownConv, posted: null },
  };
  const request = rt.locks.request(`chat:${user}@${server}`, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
    rt.state.acquiring = false;
    if (!lock) {
      rt.status('elsewhere');
      return undefined;
    }
    rt.state.holding = h;
    void become(rt, h);
    return held;
  });
  request.catch((err: unknown) => {
    rt.state.acquiring = false;
    if (isAbort(err)) lose(rt, h);
    else rt.fail(err, 'Could not acquire the chat lock.');
  });
}
