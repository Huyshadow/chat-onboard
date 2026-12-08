import { useEffect, useState } from 'react';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';

/** Whether the chat process reports `online`, from its status events. False until the first one. */
export function useDesktopOnline(access: Pick<DesktopRendererAccess, 'chat'>): boolean {
  const [online, setOnline] = useState(false);
  useEffect(() => access.chat.onStatus((status) => setOnline(status.state === 'online')), [access]);
  return online;
}
