import { z } from 'zod';
import { ChatName } from '../shared/ipc/primitives';
import { StoredAttachment } from '../shared/ipc/dal';

// main ↔ "DeskFlow DB" utilityProcess. Both sides parse: the worker is a separate crash domain and
// main treats its output like any other untrusted input.

export const ToDb = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('open'), file: z.string().min(1).max(4_096), key: z.string().length(44), user: ChatName, allowLegacyDraftImport: z.boolean() })
    .strict(),
  z.object({ type: z.literal('close') }).strict(),
  z.object({ type: z.literal('clearDrafts'), requestId: z.string().max(64) }).strict(),
  z
    .object({ type: z.literal('port'), role: z.enum(['window', 'chat', 'migrate']), portId: z.uuid(), peerId: z.number().int().nonnegative() })
    .strict(),
  z.object({ type: z.literal('mediaInfo'), requestId: z.string().max(64), mediaId: z.uuid() }).strict(),
]);
export type ToDb = z.infer<typeof ToDb>;

export const FromDb = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  z
    .object({
      type: z.literal('opened'),
      ok: z.boolean(),
      code: z.enum(['E_DB_OPEN_FAILED', 'E_DB_NEWER', 'E_DB_KEY']).optional(),
      hasData: z.boolean().optional(),
    })
    .strict(),
  z.object({ type: z.literal('closed') }).strict(),
  z.object({ type: z.literal('draftsCleared'), requestId: z.string().max(64), cleared: z.boolean() }).strict(),
  z.object({ type: z.literal('migrated'), portId: z.uuid(), convs: z.number().int().nonnegative(), messages: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('mediaInfo'), requestId: z.string().max(64), media: StoredAttachment.nullable() }).strict(),
  z
    .object({
      type: z.literal('log'),
      level: z.enum(['debug', 'info', 'warn', 'error']),
      event: z.string().max(100),
      fields: z.record(z.string(), z.union([z.string().max(500), z.number(), z.boolean(), z.null()])),
    })
    .strict(),
]);
export type FromDb = z.infer<typeof FromDb>;
