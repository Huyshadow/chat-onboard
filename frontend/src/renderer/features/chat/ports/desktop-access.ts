import type { DesktopApi } from '@shared/desktop-api';
import type { DesktopChatAccess } from '../application/access/chat-access';
import type { DirectoryPort } from '../application/directory/directory-port';
import type { PageSubmission } from '../application/send/message-submission';
import type { PageReacts } from '../application/reactions/page-reacts';

export type DesktopSendResult = Awaited<ReturnType<DesktopApi['chat']['send']>>;

/** Desktop access for the renderer: the application ports plus the operations the panel calls directly. */
export interface DesktopRendererAccess extends DesktopChatAccess {
  chat: DesktopApi['chat'];
  settings: DesktopApi['settings'];
  directory: DirectoryPort;
  /** v1/2: the Page's client_msg_id clock and held queue (R13: one per window), armed by ENGINE_READY. */
  sender: PageSubmission<DesktopSendResult>;
  /** v1/4: the Page's reaction lane, pending_reacts and overlay (§6.5, R8: one per window). */
  reacts: PageReacts;
}
