import type { perfRendererReady } from '../../../../shared/ipc/channels/perf';
import type { StartupClock } from '../../../perf/startup-clock';
import type { Handler } from '../../../../platform/router';

export function makePerfHandler(clock: Pick<StartupClock, 'rendererReady'>): Handler<typeof perfRendererReady> {
  return async (req, ctx) => ({ recorded: ctx.senderId !== null && clock.rendererReady(ctx.senderId, req) });
}
