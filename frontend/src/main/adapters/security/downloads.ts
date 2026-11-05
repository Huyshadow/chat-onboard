import type { Session } from 'electron';
import type { Logger } from '../../../platform/logger';
import { originOf } from './origins';

// DeskFlow never downloads. Without this a page can hand the native Save dialog bytes it chose
// (`<a download href="blob:…">`), and the user cannot tell who picked them. A future "Save as…" asks main.
export function applyDownloadPolicy(ses: Session, log: Logger): void {
  ses.on('will-download', (event, item) => {
    event.preventDefault();
    const url = item.getURL();
    log.warn('security.download_blocked', { source: url.startsWith('blob:') ? 'blob' : (originOf(url) ?? 'non-origin-url') });
  });
}
