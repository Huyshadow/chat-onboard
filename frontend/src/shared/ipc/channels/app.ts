import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { RelMdPath } from '../rel-path';
import { WorkspaceId } from './workspace';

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

export const DeepLinkTarget = z.object({ workspaceId: WorkspaceId, relPath: RelMdPath }).strict();
export type DeepLinkTarget = z.infer<typeof DeepLinkTarget>;

export const appTakeDeepLink = defineChannel({
  name: CHANNELS.appTakeDeepLink,
  request: z.undefined(),
  response: z.object({ link: DeepLinkTarget.nullable() }).strict(),
  errors: [],
  timeoutMs: 1_000,
  log: [],
});

export const MenuCommand = z.enum(['chooseFolder', 'focusSearch']);
export type MenuCommand = z.infer<typeof MenuCommand>;
