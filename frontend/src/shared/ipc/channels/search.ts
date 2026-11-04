import { z } from 'zod';
import { CHANNELS } from '../channel-names';
import { defineChannel } from '../contract';
import { RelMdPath } from '../rel-path';
import { WorkspaceId } from './workspace';
import { MAX_QUERY_CHARS } from '../../limits';

export const MAX_SEARCH_LIMIT = 50;
export { MAX_QUERY_CHARS };
export const MAX_SNIPPET_CHARS = 242;
export const MAX_SNIPPET_HIGHLIGHTS = 32;

export const SearchText = z.string().min(1).max(MAX_QUERY_CHARS);
export const SearchLimit = z.number().int().min(1).max(MAX_SEARCH_LIMIT);

export const SearchHit = z
  .object({
    relPath: RelMdPath,
    score: z.number().nonnegative(),
    snippet: z
      .object({
        text: z.string().max(MAX_SNIPPET_CHARS),
        highlights: z
          .array(z.object({ start: z.number().int().nonnegative(), length: z.number().int().positive() }).strict())
          .max(MAX_SNIPPET_HIGHLIGHTS),
      })
      .strict(),
  })
  .strict();
export type SearchHit = z.infer<typeof SearchHit>;

export const searchQuery = defineChannel({
  name: CHANNELS.searchQuery,
  request: z.object({ workspaceId: WorkspaceId, query: SearchText, limit: SearchLimit }).strict(),
  response: z
    .object({
      results: z.array(SearchHit).max(MAX_SEARCH_LIMIT),
      total: z.number().int().nonnegative(),
      tookMs: z.number().nonnegative(),
    })
    .strict(),
  errors: ['E_WORKSPACE_UNKNOWN', 'E_INDEX_NOT_READY', 'E_INDEXER_UNAVAILABLE'],
  timeoutMs: 3_000,
  // Search text is note content typed into a box: it never goes to the log.
  log: ['workspaceId'],
});
