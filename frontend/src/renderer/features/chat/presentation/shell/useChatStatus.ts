import { useEffect, useState } from 'react';
import type { ChatStatus } from '@renderer/features/chat/ports/desktop-chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';

function sameStatus(a: ChatStatus, b: ChatStatus): boolean {
  return a.state === b.state && a.node === b.node && a.user === b.user && a.device === b.device && a.pending === b.pending;
}

export function useChatStatus(access: Pick<DesktopRendererAccess, 'chat'>): [ChatStatus | null, (next: ChatStatus) => void] {
  const [status, setStatus] = useState<ChatStatus | null>(null);
  useEffect(() => {
    // The chat process re-sends status with every change it reports; an unchanged one must not re-render the panel.
    const off = access.chat.onStatus((next) => setStatus((current) => (current !== null && sameStatus(current, next) ? current : next)));
    void access.chat.status().then((res) => {
      if (res.ok) setStatus((current) => current ?? res.data);
    });
    return off;
  }, [access]);
  return [status, setStatus];
}
