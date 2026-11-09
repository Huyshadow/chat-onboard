import { useEffect, useState, type ReactNode } from 'react';
import type { WorkerChatApi } from '../features/chat/adapters/web/worker-api';

type Held = { kind: 'elsewhere' } | { kind: 'error'; message: string } | null;

/** Shows the chat unless the Worker cannot run it here: another tab holds it, or the Worker failed. */
export function WorkerGate({ api, children }: { api: WorkerChatApi; children: ReactNode }) {
  const [held, setHeld] = useState<Held>(null);

  useEffect(() => api.onStatus((status) => {
    if (status.state === 'elsewhere') setHeld({ kind: 'elsewhere' });
    else if (status.state === 'error') setHeld({ kind: 'error', message: status.message ?? 'Chat could not start.' });
    else setHeld(null);
  }), [api]);

  if (held?.kind === 'elsewhere') {
    return (
      <main className="app-main">
        <section aria-label="Chat" className="chat chat-signin">
          <h2>Chat is open in another tab</h2>
          <p className="muted">Only one tab can run the chat at a time. Use it here to move the session to this tab.</p>
          <button className="btn-primary" type="button" onClick={() => api.useHere()}>Use here</button>
        </section>
      </main>
    );
  }
  if (held?.kind === 'error') {
    return (
      <main className="app-main">
        <section aria-label="Chat" className="chat chat-signin">
          <p role="alert">{held.message}</p>
          <button className="btn-primary" type="button" onClick={() => location.reload()}>Reload</button>
        </section>
      </main>
    );
  }
  return children;
}
