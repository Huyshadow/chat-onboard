import type { UnreadReaction } from '@renderer/features/chat/application/react-attention';

/** The part of the platform's Notification this adapter uses (the window's, a test's fake). */
export interface NotificationApi {
  new (title: string, options?: { body?: string; tag?: string; silent?: boolean }): { onclick: ((this: unknown) => void) | null; close(): void };
  readonly permission: 'default' | 'denied' | 'granted';
}

/**
 * C3 (spec 6.6, §8.7): a notification for an unread reaction. Only when the platform has already granted permission: this never
 * asks (a prompt without a gesture is refused, and a person who said no is not asked again). The web page and the Electron window both
 * use the window's own Notification (Electron shows it as an OS notification and grants it by default), so one adapter serves both.
 * A tap on it brings the window forward and opens that chat.
 */
export function createReactNotify(deps: {
  Notification: NotificationApi | undefined;
  focus(): void;
  open(convId: number, serverId: number): void;
}): (n: UnreadReaction) => boolean {
  return (n) => {
    const Api = deps.Notification;
    if (!Api || Api.permission !== 'granted') return false;
    try {
      const note = new Api(`${n.from ?? 'Someone'} reacted to your message`, {
        body: n.reactKey ?? 'New reaction', tag: `react-${n.convId}-${n.serverId}`,
      });
      note.onclick = () => {
        deps.focus();
        deps.open(n.convId, n.serverId);
        note.close();
      };
      return true;
    } catch {
      // A platform that refuses to construct one (no permission after all): not shown, so it is not counted as notified.
      return false;
    }
  };
}
