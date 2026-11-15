# Browser attachments — design

Date: 15 Nov 2026 · Branch: `feat/chat-ui-v2-restyle` · Status: draft for approval

## Why

The browser chat has no attach button, and a file someone else sends shows as "Attachment: name (open in desktop)".
The owner wants the browser to send attachments the way the desktop does. Sending alone is not enough: a photo you
send from the browser would come back into your own thread as "open in desktop". So the browser also shows what it
receives.

This reopens a decision. `2026-11-10-browser-parity-design.md` listed browser attachments as out of scope and
`2026-11-13-chat-ui-v2-design.md` kept the "open in desktop" line. Both stand for everything else.

## Goals

- A paperclip button in the browser composer, the same `ComposerView` attach button the desktop has.
- Any file up to `MAX_UPLOAD_BYTES` (200 MiB), the desktop's limit.
- The same send states as the desktop: uploading with progress, then pending, sent, or failed with Retry.
- An upload survives a reload, a crash of the tab, and a "Use here" move to another tab: it resumes from what the
  media service already holds.
- Received and sent images and videos draw inline in the browser thread; other files show name and size with a
  Download action.

## Non-goals

- Drag-and-drop and paste from the clipboard (a follow-up; the pick path is built so they can feed it).
- Image resizing, thumbnails or previews before sending.
- Any change to the Go backend or to the media service's trust model.
- Desktop behaviour: unchanged.

## Anti-goals (a failure even if it works)

- The media service reachable from anywhere but this machine, or trusting a user name the browser chose.
- A 200 MiB file held whole in memory (the desktop never does; the browser must not either).
- A second, browser-only copy of the upload policy (retries, backoff, resume) drifting from the desktop's.

## Constraints found in the code

- The media service trusts the `X-Chat-User` / `X-Chat-Device` headers (`src/chat/adapters/media/base-url.ts`),
  so only a process on this machine may call it. Core serves it at `127.0.0.1:18801` (`backend/docker-compose.yml`).
- The browser server (`scripts/web/server.ts`) already turns the HttpOnly refresh cookie into "who is this" for
  `/api/auth/*` and `/api/directory/*` (`auth-bridge.ts`, `directory-bridge.ts`), with origin checks on writes.
- The upload policy is platform-neutral: `createAttachmentCoordinator` (`src/chat/application/attachments.ts`)
  talks to ports (`attachment-ports.ts`). `uploadFile` (`adapters/media/uploader.ts`) does the chunk loop and
  only needs a `MediaApi` and a `read(range)`.
- The Node side is the only part tied to the desktop: `upload-manager.ts` reads chunks with `fs`
  (`read-chunks.ts`), and `MediaApi.putChunk` takes a `Buffer`.
- The browser outbox already stores an attachment as a `Blob` (`indexeddb-schema.ts`, `OutboxRow.attachment.blob`)
  and the IndexedDB store maps it to an opaque `source` through `blob-source-registry.ts`. Nothing feeds it yet.
- Only one tab holds the chat Worker at a time (the multi-tab lock); another tab can take it with "Use here".

## Approaches

1. **Through the browser server (chosen).** New `/api/media/*` routes resolve the user from the cookie and forward
   to the media service with the identity headers, like the directory routes. The Worker runs the shared
   coordinator and `uploadFile` with a Blob reader and a `fetch` media client pointed at `/api/media`. Images
   load from `/api/media/{id}` with the cookie.
   Trade-off: one more hop for every chunk, all inside this machine. No backend change; the trust model is unchanged.
2. **The media service accepts access tokens and browser origins.** Cleaner long-term, one hop fewer, but a Go
   change, and the service would listen beyond loopback.
3. **Bytes over the chat socket.** A protocol change on both ends and a poor fit for 200 MiB. Ruled out.

The owner picked 1 on 15 Nov.

## Design

### Browser server: `scripts/web/media-bridge.ts`

Routes, all same-origin only (the existing origin check), all requiring the refresh cookie:

| Route | Upstream | Notes |
|---|---|---|
| `POST /api/media` | `POST /media` | JSON body `{size, sha256, mime, name}`, size ≤ `MAX_UPLOAD_BYTES` checked here too |
| `GET /api/media/{id}/status` | `GET /media/{id}/status` | |
| `PUT /api/media/{id}/chunks/{n}` | `PUT /media/{id}/chunks/{n}` | streams the body through; `X-Chunk-Sha256` passed on; body capped at the 16 MiB chunk ceiling |
| `POST /api/media/{id}/complete` | `POST /media/{id}/complete` | the 120 s complete timeout |
| `GET /api/media/{id}` | `GET /media/{id}` | passes `Range` and returns `206`/`Content-Range`; `Content-Type` from `inlineMime`, never the upstream's string; `Content-Disposition: attachment` when `?download=1` |

- Identity: the user comes from the bridge's session for the cookie; the device from the `deskflow_device` cookie.
  Never from the request. The bridge already keeps the session per cookie in memory (`auth-bridge.ts` trades an
  unknown cookie for tokens once), so a chunk request costs no account-service call.
- Upstream address: `DESKFLOW_MEDIA_SERVER` in `.env` (default `http://127.0.0.1:18801`), validated with the
  existing `mediaBaseUrl` rule (loopback addresses only). Unset or invalid: media routes answer 503, chat is unaffected.
- Upstream errors map as `media-api.ts` expects (400, 404, 409, 413, 416, 422, 503) so the client's `MediaError`
  kinds and retry rules work unchanged.
- No redirects followed (as `media-api.ts` does), no other upstream path reachable.

Exact upstream paths follow `media-api.ts`; the table names them by role.

### Shared code changes

- `MediaApi.putChunk(bytes: Uint8Array)` instead of `Buffer` (a `Buffer` is a `Uint8Array`, so the desktop is
  unchanged), and the same for `read()` results in `UploadOptions`.
- `createMediaClient` already takes `fetch` and `base`; the browser passes `base: '/api/media'`-style relative
  routing through a small browser media client (no identity headers: the cookie carries identity). Either a flag on
  `createMediaClient` or a sibling `createBrowserMediaClient` sharing the response parsing; builder's call.
- A browser upload manager, `src/chat/adapters/media/browser-upload-manager.ts`, the sibling of `upload-manager.ts`:
  same coordinator wiring, but `inspect`, `hash` and `read` work on the `Blob` from the blob source registry.

### Reading and hashing in the browser

- `read(range)`: `blob.slice(start, end).arrayBuffer()`, then `crypto.subtle.digest('SHA-256', …)` for the chunk.
- Whole-file hash: Web Crypto has no streaming digest, so it would need the whole file in memory. Use an
  incremental SHA-256 over 4 MiB slices instead. **Call:** add `@noble/hashes` (audited, no native code, already
  the common choice); a hand-written SHA-256 is not worth owning.
- Hashing runs in the Worker, never on the page.

### Picking and persistence

- Page: `ComposerView` gets `onAttach` on the browser. It opens a hidden `<input type="file">`; the picked `File` goes
  to the Worker in the existing `send` message as `attachment: { file }` (structured clone; no copy of the bytes
  on the page side).
- Worker: the engine adds the outbox entry with `state: 'uploading'`; the IndexedDB store writes the `Blob` into
  `OutboxRow.attachment.blob` (the schema already allows it) before the upload starts, so a reload finds it.
- Over the size limit, or a zero-byte file: refused on the page before it reaches the Worker, with the desktop's copy.
- The browser refuses to store the blob (storage quota): the message is not queued, and the composer says the file
  could not be saved for sending; the text draft stays.
- On reload, crash, or "Use here": the tab that holds the Worker restores the outbox, re-registers each blob, and
  the coordinator kicks; `uploadFile` asks the server's bitmap and sends only missing chunks.
- The blob is deleted with its outbox row when the message is sent or discarded.

### Viewing

- `fromChatViewMessage` builds `{ kind: 'media', attachment }` instead of `{ kind: 'elsewhere' }` when the message
  has a `mediaId`. The Worker's view messages carry the full `StoredAttachment` (today only the name).
- `attachment-display.ts`'s `mediaUrl` takes a platform resolver: desktop `media://…`, browser
  `/api/media/{id}`. `AttachmentView` is shared and unchanged otherwise.
- Download: a link to `/api/media/{id}?download=1`. The desktop's Save button stays as it is.
- Your own uploading message shows the local file (an object URL from the picked `File`) until it has a `mediaId`,
  with the same progress the desktop shows.

### Capability flag

The parity design's `capabilities.attachments` becomes `true` for the browser; the shared components already key
the attach button on whether `onAttach` is given.

## Reliability, time and concurrency (compared with Zalo PC)

- **Reliability:** like the desktop, uploads are resumable by chunk bitmap and content-addressed (re-sending the
  same file is free). The browser adds one failure mode the desktop lacks: the browser server restarting
  mid-upload, which the retry path covers (503 → retry). Zalo PC also resumes chunked uploads; it keeps the
  pending file reference on disk, we keep the bytes in IndexedDB.
- **Time:** one extra local hop per 512 KiB chunk; three chunks in flight as on the desktop.
- **Concurrency:** one Worker owns the outbox, so two tabs never upload the same entry. "Use here" aborts the old
  tab's uploads at once (the existing lock behaviour) and the new tab resumes them.

## Tests

- Media bridge, against a fake media service: identity comes from the cookie and never from the request; no cookie
  → `session_ended`; cross-origin write refused; an oversize start refused; Range forwarded and `206` returned;
  `Content-Type` comes from `inlineMime`; unknown paths 404; no redirects followed.
- Shared: the existing uploader tests run with `Uint8Array` chunks; the desktop upload-manager tests still pass.
- Browser upload manager: hash and chunk reads over a `Blob`, matching the Node reader's hashes for the same bytes.
- Worker: an attachment send persists the blob before upload; a restored outbox resumes; discard deletes the blob.
- Component: the browser composer shows the attach button; an oversize pick is refused with the desktop copy.
- E2E (browser, fake CS + fake media service): attach a photo, see progress, see it inline after send; reload
  mid-upload and it finishes; the desktop sees the browser's photo, and the browser sees the desktop's.

## Left to the builder

- Whether the browser media client is a flag on `createMediaClient` or a sibling.
- Exact chunk-hash slice size (4 MiB proposed).
- How the object-URL preview is revoked (on send or on unmount).

## Calls made by Claude (for the owner to check)

1. Sending and viewing are one feature (sending alone would show your own photo as "open in desktop").
2. The bytes of a pending upload live in IndexedDB so an upload survives a reload; the schema already had room.
3. `@noble/hashes` for the streaming whole-file hash.
4. `DESKFLOW_MEDIA_SERVER` for the media address, loopback only.
5. Drag-and-drop and paste are left for later.
