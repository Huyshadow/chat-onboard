import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { GUARD_ERROR_CODES, RelMdPath } from '../rel-path';
import { WorkspaceId } from './workspace';
import { Sha256Hex } from '../primitives';

export const MAX_NOTE_BYTES = 5 * 1024 * 1024;
export const MAX_LIST_ENTRIES = 5_000;
export const MAX_LIST_DEPTH = 32;

export const Etag = Sha256Hex;
export const IfMatch = z.union([Etag, z.literal('*'), z.null()]);
export type IfMatch = z.infer<typeof IfMatch>;

export const FileEntry = z.object({ relPath: RelMdPath }).strict();
export type FileEntry = z.infer<typeof FileEntry>;

export const ListResult = z
  .object({ files: z.array(FileEntry).max(MAX_LIST_ENTRIES), truncated: z.boolean() })
  .strict();
export type ListResult = z.infer<typeof ListResult>;

export const NoteContent = z
  .object({ content: z.string().max(MAX_NOTE_BYTES), etag: Etag, mtimeMs: z.number().nonnegative() })
  .strict();
export type NoteContent = z.infer<typeof NoteContent>;

export const WriteResult = z.object({ etag: Etag, mtimeMs: z.number().nonnegative() }).strict();
export type WriteResult = z.infer<typeof WriteResult>;

const NoteRef = z.object({ workspaceId: WorkspaceId, relPath: RelMdPath }).strict();

export const filesList = defineChannel({
  name: CHANNELS.filesList,
  request: z.object({ workspaceId: WorkspaceId }).strict(),
  response: ListResult,
  errors: ['E_WORKSPACE_UNKNOWN', 'E_WORKSPACE_UNAVAILABLE'],
  timeoutMs: 10_000,
  log: ['workspaceId'],
});

export const filesRead = defineChannel({
  name: CHANNELS.filesRead,
  request: NoteRef,
  response: NoteContent,
  errors: [...GUARD_ERROR_CODES, 'E_UNREADABLE', 'E_TOO_LARGE'],
  timeoutMs: 5_000,
  log: ['workspaceId', 'relPath'],
});

export const filesWrite = defineChannel({
  name: CHANNELS.filesWrite,
  request: NoteRef.extend({ content: z.string().max(MAX_NOTE_BYTES), ifMatch: IfMatch }).strict(),
  response: WriteResult,
  errors: [...GUARD_ERROR_CODES, 'E_CONFLICT', 'E_EXISTS', 'E_TOO_LARGE', 'E_UNWRITABLE'],
  timeoutMs: 10_000,
  log: ['workspaceId', 'relPath'],
});
