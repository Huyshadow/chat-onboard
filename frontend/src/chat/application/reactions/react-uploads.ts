import { MAX_REACT_BYTES, type ReactRecord, type ReactUploadRecord } from '@shared/domain/chat-domain';
import { recordOf, type CatalogueReact } from './react-catalogue';
import type { ReactionCache } from './reaction-cache';

// Custom react uploads (spec §6.5, ERD `react_uploads`): add → `uploading` (sha256 computed first) → the chunked media
// upload with purpose "react" → `processing` → POST /reacts/custom → ready: ONE transaction upserts `reacts` and deletes
// the upload row; rejected: `status = rejected` with the server's reason, until the user dismisses it. A restart resumes
// `uploading` rows from the media status bitmap and re-posts `processing` ones (the server dedupes by sha256).

/** One custom react file, at most 10 MB (shared/limits MAX_REACT_BYTES; SRC/backend proto.MaxReactBytes). */
export { MAX_REACT_BYTES } from '@shared/domain/chat-domain';

/** SVG or Lottie JSON (the user decided 1 Dec); both bring a client-rendered PNG still (Ruling R4). */
export type ReactFormat = 'svg' | 'lottie';
export type ReactRejection = 'too_big' | 'bad_format';

/** The answer of POST /reacts/custom. */
export type CustomReactResult = { status: 'ready'; react: CatalogueReact } | { status: 'rejected'; error: string };

export interface CustomReactApi {
  /** POST /reacts/custom. A transport failure rejects (the row stays and is tried again). */
  custom(req: { mediaId: string; name: string; replacesKey?: string; stillMediaId?: string }): Promise<CustomReactResult>;
  /** DELETE /reacts/{key} (mine). */
  remove(reactKey: string): Promise<void>;
}

/** The file a new upload is made from, already kept by the platform (desktop: a path; web: a blob key). */
export interface PickedReact {
  name: string;
  filePath: string | null;
  size: number;
  sha256: string;
  /** The first bytes of the file, enough to tell SVG / JSON apart. */
  head: Uint8Array;
  replacesKey?: string;
}

/**
 * Where the platform keeps a react's rendered still (a PNG, Ruling R4: an SVG's image, a Lottie's frame 0) beside its file. The ERD has no column for
 * it, so it is named after the file: the upload port finds it there, and discard forgets both.
 */
export const stillPathOf = (filePath: string): string => `${filePath}.still.png`;

export interface ReactUploadsDeps {
  store: Pick<ReactionCache, 'reactUploads' | 'saveReactUpload' | 'deleteReactUpload' | 'finishReactUpload'>;
  api: CustomReactApi;
  /**
   * Uploads a kept file with purpose "react" and returns its media id (resumable: an interrupted upload continues from
   * the server's bitmap, a finished one answers at once). Also uploads the still.
   */
  upload(row: ReactUploadRecord): Promise<{ mediaId: string; stillMediaId?: string }>;
  /** Forgets a kept file (ready or dismissed). */
  discard(row: ReactUploadRecord): Promise<void>;
  keepReadyStill?: boolean;
  newId(): string;
  now(): number;
  log: { warn(event: string, fields?: object): void };
}

export interface ReactUploads {
  /** Checks the file locally (≤ 10 MB, SVG / Lottie JSON), saves the row and starts it. */
  add(file: PickedReact): Promise<ReactUploadRecord>;
  /** Start of a session or reconnect: every `uploading` / `processing` row runs again. */
  resume(): Promise<void>;
  /** The user dismisses a rejected upload: the row and its kept file go. */
  dismiss(uploadId: string): Promise<void>;
  /** Deletes a react of mine on the server (it stays drawn on old messages; the next catalogue sync marks it). */
  deleteReact(reactKey: string): Promise<void>;
  /** Newest first. */
  list(): Promise<ReactUploadRecord[]>;
  /** The list changed, or a react became ready. */
  onChange(cb: (event: { uploads: ReactUploadRecord[]; ready?: ReactRecord }) => void): () => void;
  /** Resolves when every run started so far has finished (tests). */
  settled(): Promise<void>;
}

/** SVG is markup (`<svg`, `<?xml` or a comment first), Lottie is JSON (an object); the server checks the whole file.
 *  Anything else is bad_format, before any byte is uploaded. */
export function sniffReact(head: Uint8Array): ReactFormat | null {
  const first = String.fromCharCode(...head).replace(/^\xef\xbb\xbf/, '').trimStart()[0];
  return first === '<' ? 'svg' : first === '{' ? 'lottie' : null;
}

/** The upload's mime type and file extension of each format. */
export const REACT_MIME: Record<ReactFormat, string> = { svg: 'image/svg+xml', lottie: 'application/json' };
export const REACT_EXT: Record<ReactFormat, string> = { svg: 'svg', lottie: 'json' };

/** A still is a PNG, by its magic bytes. */
export const isPngHead = (head: Uint8Array): boolean => String.fromCharCode(...head.slice(0, 8)) === '\x89PNG\r\n\x1a\n';

/** The local check: the rejection, or null when the file may be uploaded. */
export function checkReact(file: Pick<PickedReact, 'size' | 'head'>): ReactRejection | null {
  if (file.size > MAX_REACT_BYTES) return 'too_big';
  return sniffReact(file.head) === null ? 'bad_format' : null;
}

export function createReactUploads(deps: ReactUploadsDeps): ReactUploads {
  const listeners = new Set<(event: { uploads: ReactUploadRecord[]; ready?: ReactRecord }) => void>();
  const running = new Map<string, Promise<void>>();

  async function changed(ready?: ReactRecord) {
    const uploads = await deps.store.reactUploads().catch((err: unknown) => {
      deps.log.warn('chat.react_uploads_read_failed', { error: String(err) });
      return null;
    });
    if (!uploads) return;
    for (const cb of [...listeners]) cb({ uploads, ...(ready && { ready }) });
  }

  async function step(row: ReactUploadRecord): Promise<void> {
    const ids = await deps.upload(row);
    if (row.status !== 'processing') {
      row = { ...row, status: 'processing' };
      await deps.store.saveReactUpload(row);
      await changed();
    }
    const result = await deps.api.custom({
      mediaId: ids.mediaId, name: row.name,
      ...(row.replacesKey !== null && { replacesKey: row.replacesKey }),
      ...(ids.stillMediaId !== undefined && { stillMediaId: ids.stillMediaId }),
    });
    if (result.status === 'rejected') {
      await deps.store.saveReactUpload({ ...row, status: 'rejected', error: result.error });
      await changed();
      return;
    }
    // Ready: the react (its rev from the server) and the end of the upload row, in one transaction. The still is the
    // server's `media/<id>`: the same bytes this device just sent, so it counts as downloaded.
    const react: ReactRecord = { ...recordOf(result.react), staticPath: result.react.ownerId === null || deps.keepReadyStill === false ? null : result.react.staticPath };
    await deps.store.finishReactUpload(row.uploadId, react);
    await deps.discard(row).catch((err: unknown) => deps.log.warn('chat.react_upload_discard_failed', { uploadId: row.uploadId, error: String(err) }));
    await changed(react);
  }

  /** One run per row at a time; a transport failure leaves the row as it is for the next resume. */
  function run(row: ReactUploadRecord): Promise<void> {
    const busy = running.get(row.uploadId);
    if (busy) return busy;
    const p = step(row)
      .catch((err: unknown) => deps.log.warn('chat.react_upload_failed', { uploadId: row.uploadId, status: row.status, error: String(err) }))
      .finally(() => running.delete(row.uploadId));
    running.set(row.uploadId, p);
    return p;
  }

  return {
    async add(file) {
      const rejected = checkReact(file);
      const row: ReactUploadRecord = {
        uploadId: deps.newId(), name: file.name, filePath: file.filePath, sha256: file.sha256,
        replacesKey: file.replacesKey ?? null, status: rejected ? 'rejected' : 'uploading', error: rejected, createdAt: deps.now(),
      };
      if (rejected) {
        // Rejected here: nothing is uploaded and the kept file is not needed (the row stays until dismissed).
        if (row.filePath !== null) await deps.discard(row).catch(() => undefined);
        row.filePath = null;
      }
      await deps.store.saveReactUpload(row);
      await changed();
      if (!rejected) void run(row);
      return row;
    },

    async resume() {
      const earlier = new Map(running);
      const rows = await deps.store.reactUploads();
      await Promise.all(rows.map(async (row) => {
        const active = running.get(row.uploadId) ?? earlier.get(row.uploadId);
        if (active) {
          await active;
          const current = (await deps.store.reactUploads()).find((item) => item.uploadId === row.uploadId);
          if (current && current.status !== 'rejected') void run(current);
        } else if (row.status !== 'rejected') {
          void run(row);
        }
      }));
    },

    async dismiss(uploadId) {
      const row = (await deps.store.reactUploads()).find((r) => r.uploadId === uploadId);
      if (!row || row.status !== 'rejected') return;
      await deps.store.deleteReactUpload(uploadId);
      if (row.filePath !== null) await deps.discard(row).catch(() => undefined);
      await changed();
    },

    deleteReact: (reactKey) => deps.api.remove(reactKey),

    list: () => deps.store.reactUploads(),

    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    async settled() {
      while (running.size > 0) await Promise.all([...running.values()]);
    },
  };
}
