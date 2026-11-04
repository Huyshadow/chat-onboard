import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';

// Milliseconds since the page's own navigation start. Main never adds these to its clock: they are
// another process's numbers, logged beside main's receipt time, not instead of it.
const PageMs = z.number().finite().min(0).max(600_000);

export const perfRendererReady = defineChannel({
  name: CHANNELS.perfRendererReady,
  request: z.object({ firstRenderMs: PageMs, interactiveMs: PageMs }).strict(),
  response: z.object({ recorded: z.boolean() }).strict(),
  errors: [],
  timeoutMs: 1_000,
  log: ['firstRenderMs', 'interactiveMs'],
});
