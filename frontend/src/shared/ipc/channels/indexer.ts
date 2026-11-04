import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { WorkspaceId } from './workspace';

export const JobId = z.uuid();

const Count = z.number().int().nonnegative();

export const INDEX_FAILURE_CODES = ['E_INDEXER_CRASHED', 'E_INDEXER_HUNG', 'E_WORKSPACE_UNAVAILABLE', 'E_INTERNAL'] as const;
export type IndexFailureCode = (typeof INDEX_FAILURE_CODES)[number];

export const IndexStatus = z.discriminatedUnion('state', [
  z.object({ state: z.literal('idle') }).strict(),
  z.object({ state: z.literal('running'), jobId: JobId, filesDone: Count, filesTotal: Count.nullable() }).strict(),
  z
    .object({
      state: z.literal('ready'),
      docCount: Count,
      termCount: Count,
      builtAt: z.number().nonnegative(),
      skipped: Count,
      truncated: z.boolean(),
    })
    .strict(),
  z.object({ state: z.literal('failed'), code: z.enum(INDEX_FAILURE_CODES), retryable: z.boolean() }).strict(),
]);
export type IndexStatus = z.infer<typeof IndexStatus>;

export const indexStart = defineChannel({
  name: CHANNELS.indexStart,
  request: z.object({ workspaceId: WorkspaceId }).strict(),
  response: z.object({ jobId: JobId, alreadyRunning: z.boolean() }).strict(),
  errors: ['E_WORKSPACE_UNKNOWN', 'E_WORKSPACE_UNAVAILABLE', 'E_INDEXER_UNAVAILABLE'],
  timeoutMs: 5_000,
  log: ['workspaceId'],
});

export const indexCancel = defineChannel({
  name: CHANNELS.indexCancel,
  request: z.object({ jobId: JobId }).strict(),
  response: z.object({ cancelled: z.boolean() }).strict(),
  errors: [],
  timeoutMs: 5_000,
  log: ['jobId'],
});

export const indexStatus = defineChannel({
  name: CHANNELS.indexStatus,
  request: z.object({ workspaceId: WorkspaceId }).strict(),
  response: IndexStatus,
  errors: ['E_WORKSPACE_UNKNOWN'],
  timeoutMs: 5_000,
  log: ['workspaceId'],
});
