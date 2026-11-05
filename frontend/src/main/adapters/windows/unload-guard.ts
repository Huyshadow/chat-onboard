import type { Logger } from '../../../platform/logger';

export interface UnloadGuardTarget {
  on(event: 'will-prevent-unload', listener: (event: { preventDefault(): void }) => void): void;
}

export function installUnloadGuard(target: UnloadGuardTarget, confirmDiscard: () => boolean, log: Logger): void {
  target.on('will-prevent-unload', (event) => {
    const discarded = confirmDiscard();
    log.info('window.unload_prevented', { discarded });
    // For this event preventDefault() overrides the page's beforeunload veto, i.e. it lets the unload happen.
    if (discarded) event.preventDefault();
  });
}
