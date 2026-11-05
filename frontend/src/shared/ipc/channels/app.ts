import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';

export const AppInfo = z
  .object({
    name: z.string().min(1),
    version: z.string().regex(/^\d+\.\d+\.\d+/),
    platform: z.enum(['darwin', 'win32', 'linux']),
    versions: z
      .object({
        electron: z.string(),
        chrome: z.string(),
        node: z.string(),
      })
      .strict(),
  })
  .strict();
export type AppInfo = z.infer<typeof AppInfo>;

export const appGetInfo = defineChannel({
  name: CHANNELS.appGetInfo,
  request: z.undefined(),
  response: AppInfo,
  errors: [],
  timeoutMs: 1_000,
  log: [],
});
