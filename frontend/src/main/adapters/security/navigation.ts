import type { WebContents } from 'electron';
import type { Logger } from '../../../platform/logger';
import { isSafeExternalUrl } from './external-links';
import { isTrustedUrl, originOf } from './origins';

export interface NavigationDeps {
  origins: readonly string[];
  openLink(url: string): Promise<boolean>;
  log: Logger;
  now?: () => number;
}

export const WINDOW_OPEN_LIMIT = { max: 3, windowMs: 10_000 };

export function decideWindowOpen(url: string): { action: 'deny'; openExternally: boolean } {
  return { action: 'deny', openExternally: isSafeExternalUrl(url) };
}

export function applyNavigationPolicy(wc: WebContents, deps: NavigationDeps): void {
  const guard = (event: { url: string; preventDefault(): void }) => {
    if (isTrustedUrl(event.url, deps.origins)) return;
    event.preventDefault();
    deps.log.warn('security.navigation_blocked', { target: redact(event.url) });
  };

  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  // will-navigate only fires for the main frame; an iframe the page injects navigates through this one.
  wc.on('will-frame-navigate', guard);
  wc.on('will-attach-webview', (event) => {
    event.preventDefault();
    deps.log.warn('security.webview_blocked');
  });
  // Per window: one flooding page must not use up another window's budget.
  const now = deps.now ?? Date.now;
  let opened: number[] = [];
  wc.setWindowOpenHandler(({ url }) => {
    const decision = decideWindowOpen(url);
    if (decision.openExternally) {
      const at = now();
      opened = opened.filter((t) => at - t < WINDOW_OPEN_LIMIT.windowMs);
      if (opened.length < WINDOW_OPEN_LIMIT.max) {
        opened.push(at);
        void deps.openLink(url);
      } else {
        deps.log.warn('security.window_open_rate_limited', { target: redact(url) });
      }
    } else {
      deps.log.warn('security.window_open_blocked', { target: redact(url) });
    }
    return { action: decision.action };
  });
}

function redact(url: string): string {
  return originOf(url) ?? 'non-origin-url';
}
