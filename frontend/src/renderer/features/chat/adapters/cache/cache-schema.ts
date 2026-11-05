import { z } from 'zod/mini';

// zod/mini, not zod: the renderer and its worker are bundled for the browser, and mini's functional
// API tree-shakes to the few validators used here instead of pulling the whole library in.

export const CachedMessage = z.object({
  identity: z.string(),
  convId: z.number(),
  seq: z.number(),
  sender: z.string(),
  body: z.string(),
  ts: z.number(),
  mine: z.boolean(),
});
export type CachedMessage = z.infer<typeof CachedMessage>;

export const DraftRow = z.object({ text: z.string() });

export const SearchHit = z.object({ convId: z.number(), seq: z.number(), sender: z.string(), body: z.string(), ts: z.number() });
export type SearchHit = z.infer<typeof SearchHit>;

export const SearchRequest = z.object({ requestId: z.number(), identity: z.string(), query: z.string() });
export type SearchRequest = z.infer<typeof SearchRequest>;

export const SearchReply = z.object({ requestId: z.number(), ok: z.boolean(), hits: z.array(SearchHit) });
export type SearchReply = z.infer<typeof SearchReply>;
