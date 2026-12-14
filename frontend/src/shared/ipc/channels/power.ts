import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { PowerSignalsWire } from '../../power-signals';

/** The machine's power signals now (REACTION_POWER_LADDER=1; null when off): the page asks before it draws anything, so the first
 * reaction workers already start at the level the machine asks for (a page reloaded after an out-of-memory crash most of all). */
export const powerCurrent = defineChannel({
  name: CHANNELS.powerCurrent,
  request: z.undefined(),
  response: PowerSignalsWire.nullable(),
  errors: [],
  timeoutMs: 1_000,
  log: [],
});
