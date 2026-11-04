import { useEffect, useState } from 'react';
import type { ChatStatus } from '../../../../shared/ipc/channels/chat';
import { desktop } from '../../../lib/desktop';

function sameStatus(a: ChatStatus, b: ChatStatus): boolean {
  return a.state === b.state && a.node === b.node && a.user === b.user && a.server === b.server && a.pending === b.pending && a.migration?.done === b.migration?.done && a.migration?.total === b.migration?.total;
}

export function useChatStatus(): [ChatStatus | null, (next: ChatStatus) => void] {
  const [status, setStatus] = useState<ChatStatus | null>(null);
  useEffect(() => {
    // The chat process re-sends status with every change it reports; an unchanged one must not re-render the panel.
    const off = desktop.chat.onStatus((next) => setStatus((current) => (current !== null && sameStatus(current, next) ? current : next)));
    void desktop.chat.status().then((res) => {
      if (res.ok) setStatus((current) => current ?? res.data);
    });
    return off;
  }, []);
  return [status, setStatus];
}
