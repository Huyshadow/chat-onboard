import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';

export const MAX_WORKSPACES = 20;

export const WorkspaceId = z.uuid();
export const WorkspaceStatus = z.enum(['available', 'unavailable']);
export type WorkspaceStatus = z.infer<typeof WorkspaceStatus>;

export const WorkspaceSummary = z
  .object({
    id: WorkspaceId,
    name: z.string().min(1).max(255),
    status: WorkspaceStatus,
  })
  .strict();
export type WorkspaceSummary = z.infer<typeof WorkspaceSummary>;

const WorkspaceRef = z.object({ id: WorkspaceId }).strict();

export const ChooseResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('cancelled') }).strict(),
  z.object({ status: z.literal('chosen'), workspace: WorkspaceSummary }).strict(),
]);

export const workspaceChoose = defineChannel({
  name: CHANNELS.workspaceChoose,
  request: z.undefined(),
  response: ChooseResult,
  errors: ['E_BUSY', 'E_ROOT_NOT_ALLOWED', 'E_WORKSPACE_UNAVAILABLE'],
  timeoutMs: 600_000,
  log: [],
});

export const workspaceList = defineChannel({
  name: CHANNELS.workspaceList,
  request: z.undefined(),
  response: z.object({ workspaces: z.array(WorkspaceSummary).max(MAX_WORKSPACES) }).strict(),
  errors: [],
  timeoutMs: 5_000,
  log: [],
});

export const workspaceOpen = defineChannel({
  name: CHANNELS.workspaceOpen,
  request: WorkspaceRef,
  response: WorkspaceSummary,
  errors: ['E_WORKSPACE_UNKNOWN', 'E_WORKSPACE_UNAVAILABLE'],
  timeoutMs: 5_000,
  log: ['id'],
});

export const workspaceForget = defineChannel({
  name: CHANNELS.workspaceForget,
  request: WorkspaceRef,
  response: z.object({ forgotten: z.boolean() }).strict(),
  errors: [],
  timeoutMs: 5_000,
  log: ['id'],
});
