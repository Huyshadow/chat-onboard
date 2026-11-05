import type { IpcMainInvokeEvent } from 'electron';
import { isTrustedUrl } from './origins';

export interface SenderFrameInfo {
  url: string;
  isTopLevel: boolean;
  webContentsId: number;
}

export function senderInfoFromEvent(event: IpcMainInvokeEvent): SenderFrameInfo | null {
  const frame = event.senderFrame;
  if (!frame) return null;
  return { url: frame.url, isTopLevel: frame.parent === null, webContentsId: event.sender.id };
}

export function isTrustedSender(
  info: SenderFrameInfo | null,
  trustedIds: ReadonlySet<number>,
  origins: readonly string[],
): boolean {
  return info !== null && info.isTopLevel && trustedIds.has(info.webContentsId) && isTrustedUrl(info.url, origins);
}
