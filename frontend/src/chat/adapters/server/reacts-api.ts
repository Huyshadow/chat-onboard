import { z } from 'zod';
import { REACT_PART_NAMES } from '@shared/domain/chat-domain';
import type { CatalogueReact, ReactsApi } from '@chat/application/reactions/react-catalogue';
import type { CustomReactApi } from '@chat/application/reactions/react-uploads';
import { MAX_REACT_PART_BYTES } from '@shared/react-part-path';
import { deviceIdentity, readCapped } from '../media/media-api';

export type { CatalogueReact, CataloguePage, ReactsApi } from '@chat/application/reactions/react-catalogue';

// The v1 react catalogue over HTTP (spec §6.5, §8.14), on the core's public base next to /difference and /media, with
// the same Bearer device token. SRC/backend internal/core/adapters/http/chat/reacts.go is the other side.

export const REACTS_TIMEOUT_MS = 10_000;
/** A catalogue page is builtins + mine (+ the asked-for keys): 1000 rows of ~400 bytes is well under this. */
const MAX_REPLY_BYTES = 1024 * 1024;

export type ReactsErrorKind = 'bad_request' | 'forbidden' | 'not_found' | 'session_ended' | 'unavailable';

/** retryable: the same request may be sent again (503, a timeout, a dropped socket, a broken answer). */
export class ReactsError extends Error {
  constructor(
    readonly kind: ReactsErrorKind,
    readonly status: number | null,
  ) {
    super(`reacts ${kind}${status === null ? '' : ` (${status})`}`);
    this.name = 'ReactsError';
  }

  get retryable(): boolean {
    return this.kind === 'unavailable';
  }
}

const KIND_BY_STATUS: Record<number, ReactsErrorKind> = { 400: 'bad_request', 401: 'session_ended', 403: 'forbidden', 404: 'not_found' };

const Key = z.string().min(1).max(64);
const WirePart = z.object({ media_id: z.string().min(1).max(64), sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) });
// An unknown part name fails the whole page (-> 'unavailable'): the picker never draws half a react.
const WireParts = z.partialRecord(z.enum(REACT_PART_NAMES), WirePart).superRefine((parts, ctx) => {
  for (const name of Object.keys(parts)) if (!(REACT_PART_NAMES as readonly string[]).includes(name)) ctx.addIssue({ code: 'custom', message: `unknown part ${name}` });
});
const WireReact = z.object({
  react_key: Key,
  react_id: z.string().min(1).max(64),
  name: z.string().max(64),
  owner_id: z.string().min(1).max(64).nullable(),
  rev: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  deleted: z.boolean(),
  renderer: z.string().min(1).max(32),
  static_path: z.string().min(1).max(1024),
  animation_path: z.string().min(1).max(1024).nullable(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  parts: WireParts,
});
const WireCatalogue = z.object({ reacts: z.array(WireReact).max(5_000), rev: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) });

/** A still is a PNG: an SVG's or a Lottie's client-rendered still, or the file itself of an older PNG / GIF react (≤ 10 MB like its react). */
export const MAX_REACT_STILL_FETCH = 10 * 1024 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A media id goes into the URL path: letters, digits and dashes only (the server's are UUIDs). */
const PART_MEDIA_ID = /^[0-9A-Za-z-]{1,64}$/;
const STILL_PATH = /^media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ReactsClientOptions {
  /** HELLO_OK.media (desktop) or the page's `/api` (browser). */
  base: string;
  user: string;
  device: string;
  /** The device's access token (Bearer, like /media); absent in the browser, whose bridge holds it. */
  token?: () => Promise<string>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  saveStill?(mediaId: string, bytes: Uint8Array): Promise<void>;
}

export const reactFromWire = (r: z.infer<typeof WireReact>): CatalogueReact => ({
  reactKey: r.react_key, reactId: r.react_id, name: r.name, ownerId: r.owner_id, rev: r.rev, deleted: r.deleted,
  renderer: r.renderer, staticPath: r.static_path, animationPath: r.animation_path, sha256: r.sha256,
  parts: Object.fromEntries(Object.entries(r.parts).map(([name, p]) => [name, { mediaId: p.media_id, sha256: p.sha256, bytes: p.bytes }])),
});

export { WireReact };

/** The shared request plumbing of the catalogue and custom-react calls. */
export function reactsRequester(opts: ReactsClientOptions) {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REACTS_TIMEOUT_MS;
  const identity = deviceIdentity(opts, () => new ReactsError('session_ended', null));

  async function request(path: string, init: { method: string; body?: string } = { method: 'GET' }): Promise<Response> {
    const headers: Record<string, string> = { ...(init.body !== undefined && { 'Content-Type': 'application/json' }), ...await identity() };
    try {
      // redirect: 'error': a 3xx would carry the identity headers to wherever it pointed.
      return await doFetch(`${opts.base}${path}`, { ...init, headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    } catch {
      throw new ReactsError('unavailable', null);
    }
  }

  async function fail(res: Response): Promise<never> {
    await res.body?.cancel();
    throw new ReactsError(KIND_BY_STATUS[res.status] ?? 'unavailable', res.status);
  }

  async function json<S extends z.ZodType>(res: Response, schema: S): Promise<z.output<S>> {
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(await readCapped(res, MAX_REPLY_BYTES)));
    } catch {
      throw new ReactsError('unavailable', res.status);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ReactsError('unavailable', res.status);
    return parsed.data;
  }

  return { request, fail, json };
}

export function createReactsClient(opts: ReactsClientOptions): ReactsApi {
  const { request, fail, json } = reactsRequester(opts);
  return {
    async list(sinceRev, keys = []) {
      const q = `since_rev=${sinceRev}${keys.length > 0 ? `&keys=${keys.map(encodeURIComponent).join(',')}` : ''}`;
      const res = await request(`/reacts?${q}`);
      if (!res.ok) return fail(res);
      const page = await json(res, WireCatalogue);
      return { reacts: page.reacts.map(reactFromWire), rev: page.rev };
    },
    async byKey(reactKey) {
      const res = await request(`/reacts/${encodeURIComponent(reactKey)}`);
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) return fail(res);
      return reactFromWire(await json(res, WireReact));
    },
    async part(mediaId, maxBytes) {
      if (!PART_MEDIA_ID.test(mediaId)) throw new ReactsError('bad_request', null);
      const res = await request(`/media/${mediaId}`);
      if (!res.ok) return fail(res);
      try {
        return await readCapped(res, Math.max(0, Math.min(maxBytes, MAX_REACT_PART_BYTES)));
      } catch {
        throw new ReactsError('unavailable', res.status);
      }
    },
    async still(react) {
      if (!STILL_PATH.test(react.staticPath)) throw new ReactsError('bad_request', null);
      const res = await request(`/${react.staticPath}`);
      if (!res.ok) return fail(res);
      let bytes: Uint8Array;
      try {
        bytes = await readCapped(res, MAX_REACT_STILL_FETCH);
      } catch {
        throw new ReactsError('unavailable', res.status);
      }
      if (!PNG_MAGIC.every((b, i) => bytes[i] === b)) throw new ReactsError('unavailable', res.status);
      await opts.saveStill?.(react.staticPath.slice('media/'.length), bytes);
      return react.staticPath;
    },
  };
}

const CustomResult = z.union([
  z.object({ status: z.literal('ready'), react_key: Key, rev: z.number().int().min(1), react: WireReact }),
  z.object({ status: z.literal('rejected'), error: z.string().min(1).max(64) }),
]);

/** POST /reacts/custom and DELETE /reacts/{key} (spec §6.5, §8.14): what the upload lane calls. */
export function createCustomReactClient(opts: ReactsClientOptions): CustomReactApi {
  const { request, fail, json } = reactsRequester(opts);
  return {
    async custom(req) {
      const body = JSON.stringify({
        media_id: req.mediaId, name: req.name,
        ...(req.replacesKey !== undefined && { replaces_key: req.replacesKey }),
        ...(req.stillMediaId !== undefined && { still_media_id: req.stillMediaId }),
      });
      const res = await request('/reacts/custom', { method: 'POST', body });
      if (res.status === 400 || res.status === 403 || res.status === 404) {
        await res.body?.cancel();
        return { status: 'rejected', error: KIND_BY_STATUS[res.status]! };
      }
      // 422 is an answer (rejected with a reason), not a failure.
      if (!res.ok && res.status !== 422) return fail(res);
      const out = await json(res, CustomResult);
      return out.status === 'ready' ? { status: 'ready', react: reactFromWire(out.react) } : { status: 'rejected', error: out.error };
    },
    async remove(reactKey) {
      const res = await request(`/reacts/${encodeURIComponent(reactKey)}`, { method: 'DELETE' });
      if (!res.ok) return fail(res);
      await res.body?.cancel();
    },
  };
}
