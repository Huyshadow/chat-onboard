import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { WorkerChatApi } from '../features/chat/adapters/web/worker-api';
import { TabNotice } from './TabNotice';

type Held = { kind: 'elsewhere' | 'displaced' } | { kind: 'error'; message: string } | null;

/** Shows the chat unless the Worker cannot run it here: another tab holds it, or the Worker failed. */
export function WorkerGate({ api, children }: { api: WorkerChatApi; children: ReactNode }) {
  const [held, setHeld] = useState<Held>(null);
  // True while this page has run the chat, so `elsewhere` then means another tab took it from us rather than held it first.
  const ranHere = useRef(false);

  useEffect(() => api.onStatus((status) => {
    switch (status.state) {
      case 'connecting':
      case 'syncing':
      case 'online':
      case 'offline':
        ranHere.current = true;
        setHeld(null);
        return;
      case 'off':
      case 'signedOut':
        ranHere.current = false;
        setHeld(null);
        return;
      case 'elsewhere':
        setHeld({ kind: ranHere.current ? 'displaced' : 'elsewhere' });
        return;
      case 'error':
        setHeld({ kind: 'error', message: status.message ?? 'Chat could not start.' });
    }
  }), [api]);

  if (held === null) return children;
  return (
    <TabNotice
      variant={held.kind}
      message={held.kind === 'error' ? held.message : undefined}
      onUseHere={() => api.useHere()}
      onReload={() => location.reload()}
    />
  );
}
