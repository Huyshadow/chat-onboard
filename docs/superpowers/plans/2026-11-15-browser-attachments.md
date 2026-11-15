# Browser Attachments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The browser chat sends any file up to 200 MiB the way the desktop does (resumable, with progress and Retry), and draws received and sent images, videos and files instead of "open in desktop".

**Architecture:** The browser server gets `/api/media/*` routes that take the user from the refresh cookie and forward to the loopback media service with the identity headers. The chat Worker runs the shared attachment coordinator and `uploadFile` against those routes, reading chunks from a `Blob` kept in IndexedDB. The page picks the file and draws the shared `AttachmentView` with a browser media URL.

**Tech Stack:** TypeScript, React 19, zod 4 (`zod/mini` in shared protocol), Node `http` (browser server), IndexedDB, Web Crypto, `@noble/hashes` (new), vitest 5, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-15-browser-attachments-design.md`

All paths below are relative to `frontend/`. Run commands from `frontend/`.

## Global Constraints

- Size limit: `MAX_UPLOAD_BYTES` from `@shared/media` (200 MiB). No second constant.
- Media upstream: `DESKFLOW_MEDIA_SERVER`, default `http://127.0.0.1:18801`, accepted only through `mediaBaseUrl` (loopback addresses only). Unset or invalid → every `/api/media/*` route answers 503; chat is unaffected.
- Identity on media requests comes only from the bridge session (`user.id`) and the `deskflow_device` cookie. Never from the request.
- No redirects followed on upstream calls (`redirect: 'error'`).
- `Content-Type` of a served file comes from `inlineMime(...)`, never the upstream string; anything not inline is served as `application/octet-stream` with `Content-Disposition: attachment`.
- The Worker bundle must not import Node modules or use `Buffer`.
- No file held whole in memory: chunk reads are `blob.slice(...)`; the whole-file hash is incremental over 4 MiB slices.
- The retry, backoff and resume policy lives only in `createAttachmentCoordinator` and `uploadFile`. The browser reuses them; it does not copy them.
- Copy reused from `ui-copy.ts`: `E_ATTACHMENT_TOO_LARGE` "Files up to 200 MB can be sent.", `E_ATTACHMENT_UNREADABLE`, `E_MEDIA_UNAVAILABLE`. New: `E_ATTACHMENT_NOT_SAVED` "The file could not be saved for sending. Free some browser storage and try again."
- Desktop behaviour unchanged: every existing desktop test keeps passing untouched (except where a `Buffer` type becomes `Uint8Array`).
- Before e2e: `rm -rf .vite out .run`; `reaction/*` e2e failures are baseline.

## Review Focus

1. **"Use here" mid-upload.** The old tab's upload stops at once and the new tab finishes it from the server's bitmap with no chunk sent twice to completion and no second message. Test: Task 7 e2e `use here mid-upload finishes in the new tab`.
2. **Bridge restart / session ended mid-upload.** A 401 from `/api/media` (cookie gone) must surface as the session ending, not as an endless retry; a 503 retries. Test: Task 2 `no cookie → 401 session_ended` and Task 4 `a 401 from media fails the upload without retrying`.
3. **Same file sent twice / to two chats.** Content addressing gives the same `mediaId`; both messages send and both draw. Test: Task 4 `two sends of one blob both finish`.
4. **A received non-inline type with an inline-looking name** (`evil.png` stored as `image/svg+xml`). It must be a file row with Download, served as `application/octet-stream` + `attachment`. Test: Task 2 `svg is never served inline` and Task 6 `kind comes from mime, not name`.
5. **Browser storage quota.** A blob IndexedDB refuses must not leave a ghost "uploading" row; the draft stays. Test: Task 5 `a quota error refuses the send and keeps nothing`.

---

### Task 1: Worker-safe shared media client

**Files:**
- Modify: `src/chat/adapters/media/uploader.ts` (`MediaApi.putChunk`, `UploadOptions.read` → `Uint8Array`)
- Modify: `src/chat/adapters/media/media-api.ts` (no `Buffer`; add `createBrowserMediaClient`)
- Modify: `src/main/adapters/chat/chat-media.ts` only if the `getRange` type change needs it
- Test: `tests/unit/chat/media-client.test.ts`

**Interfaces:**
- Produces: `putChunk(mediaId: string, index: number, bytes: Uint8Array, sha256: string): Promise<void>`; `UploadOptions.read(range: ChunkRange): Promise<{ bytes: Uint8Array; sha256: string }>`; `MediaClient.getRange(...): Promise<Uint8Array>`.
- Produces: `createBrowserMediaClient(opts: BrowserMediaClientOptions): MediaApi` where `BrowserMediaClientOptions = { base: string; fetch?: typeof fetch; timeoutMs?: number; completeTimeoutMs?: number; signal?: AbortSignal }`. Same paths, errors and parsing as `createMediaClient`, without the identity headers. Both are built on one private factory that takes the extra headers, so response handling is shared.

- [ ] **Step 1: Write the failing tests** in `media-client.test.ts`:
  - `browser client sends no identity headers`: against `fakeZlM3()`, `createBrowserMediaClient({ base: url })` then `start(...)`; `seen[0].headers['x-chat-user']` is `undefined`.
  - `browser client puts every path under its base`: with a stub `fetch` and `base: '/api'`, `status(ID)` requests `'/api/media/' + ID + '/status'`.
  - `the shared client reads JSON and ranges without Buffer`: run `start` and `getRange` with `globalThis.Buffer` temporarily set to `undefined`; both succeed, and `getRange` returns a `Uint8Array` of length `end - start`.
- [ ] **Step 2:** `pnpm vitest run tests/unit/chat/media-client.test.ts` → the four new tests FAIL.
  - `401 is session_ended and not retryable`: a stub answering 401 throws `MediaError` with `kind === 'session_ended'` and `retryable === false`.
- [ ] **Step 3: Implement.** Add `'session_ended'` to `MediaErrorKind` for status 401. `readCapped` collects into one `Uint8Array`; `json` decodes with `TextDecoder`. `putChunk` still copies the bytes into its own `ArrayBuffer` for the body.
- [ ] **Step 4:** `pnpm vitest run tests/unit/chat` → PASS (the uploader and desktop upload-manager tests included). `grep -n Buffer src/chat/adapters/media/media-api.ts src/chat/adapters/media/uploader.ts` → no output. `pnpm tsc --noEmit -p .` → clean.
- [ ] **Step 5: Commit** `refactor(chat): media client and uploader take Uint8Array, add a browser media client`

---

### Task 2: Media bridge on the browser server

**Files:**
- Create: `scripts/web/media-bridge.ts`
- Modify: `scripts/web/server.ts` (route `/api/media`, option `mediaUrl`, test seam `mediaFetch`), `scripts/web/main.ts` (read `DESKFLOW_MEDIA_SERVER`), `.env.example` (document it)
- Test: `tests/unit/scripts/media-bridge.test.ts` (through `startWebServer`, against `fakeZlM3` from `tests/helpers/fake-zl-m3.ts` and a fake `AuthClient` as in `web-server.test.ts`)

**Interfaces:**
- Consumes: `AuthBridge.session(req)` → `{ status: 200, body: { user: { id, displayName } | null, device? } }`; `mediaBaseUrl`, `inlineMime`, `MAX_UPLOAD_BYTES`.
- Produces: `startWebServer({ ..., mediaUrl?: string, mediaFetch?: typeof fetch })`. Routes: `POST /api/media`, `GET /api/media/{id}/status`, `PUT /api/media/{id}/chunks/{n}`, `POST /api/media/{id}/complete`, `GET /api/media/{id}[?download=1]`. Upstream paths are the Go handler's: `/media`, `/media/{id}/status`, `/media/{id}/chunks/{n}`, `/media/{id}/complete`, `/media/{id}`. Error bodies `{ error: <MediaErrorKind | 'session_ended'> }` with the upstream status (400, 404, 409, 413, 416, 422, 503); 401 for no or dead session.
- `createMediaBridge(deps: { bridge: Pick<AuthBridge, 'session'>; base: string | null; fetch?: typeof fetch }): { handle(req: http.IncomingMessage, res: http.ServerResponse, target: URL, cookies: BridgeRequest): Promise<void> }` (the server passes the cookies it already parsed).

- [ ] **Step 1: Write the failing tests**, one `it` each:
  - `forwards the session's user and device, never the request's`: the page sends `X-Chat-User: mallory`; upstream sees `x-chat-user` = the session's `user.id` and `x-chat-device` = the device cookie.
  - `no cookie → 401 session_ended`, and no upstream request was made.
  - `a write from another origin is refused`: `POST /api/media` with `Origin: http://evil` → 403.
  - `an oversize start is refused here`: `size: MAX_UPLOAD_BYTES + 1` → 413, no upstream request.
  - `a chunk body over 16 MiB is refused` → 413.
  - `Range is forwarded and 206 comes back` with the upstream `Content-Range`.
  - `svg is never served inline`: upstream stored `image/svg+xml` → `Content-Type: application/octet-stream`, `Content-Disposition: attachment`.
  - `?download=1 sets attachment on an inline type`.
  - `unknown media paths 404` (`/api/media/x/y/z`, a non-UUID id), and `upstream redirects are not followed` (upstream 302 → 503).
  - `media off: unset or non-loopback DESKFLOW_MEDIA_SERVER answers 503`, while `/api/config` still answers 200.
- [ ] **Step 2:** `pnpm vitest run tests/unit/scripts/media-bridge.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement.** Stream the PUT body through (`duplex: 'half'`), counting bytes and aborting past 16 MiB. Stream the GET body back. Pass only `Content-Type`, `X-Chunk-Sha256` (PUT) and `Range` (GET) upstream. `server.requestTimeout` stays 10 s; `complete` is bounded by `COMPLETE_TIMEOUT_MS` on the upstream call.
- [ ] **Step 4:** `pnpm vitest run tests/unit/scripts` → PASS (the existing web-server tests included).
- [ ] **Step 5: Commit** `feat(web): /api/media routes forward to the loopback media service with the cookie's identity`

---

### Task 3: Browser upload manager (Blob reads, streaming hash)

**Files:**
- Modify: `package.json` (add `@noble/hashes`, exact current version)
- Create: `src/chat/adapters/media/blob-chunks.ts`
- Create: `src/chat/adapters/media/browser-upload-manager.ts`
- Test: `tests/unit/chat/browser-upload-manager.test.ts`

**Interfaces:**
- Produces in `blob-chunks.ts`: `hashBlob(blob: Blob, sliceBytes = 4 * 1024 * 1024): Promise<string>` (lowercase hex, `sha256.create()` from `@noble/hashes/sha2` fed slice by slice) and `readBlobChunk(blob: Blob, range: ChunkRange): Promise<{ bytes: Uint8Array; sha256: string }>` (`crypto.subtle.digest`; throws `'file shrank while uploading'` when the slice is short).
- Produces: `createBrowserUploadManager(deps: BrowserUploadManagerDeps): UploadManager`, the same `UploadManager` interface as `upload-manager.ts`. `BrowserUploadManagerDeps` = `UploadManagerDeps` minus `user`, `device`, `resolveSource`, `makeMedia`, `hash`, `statFile`, plus `resolveBlob(source: string): Blob | null` and `makeMedia(opts: BrowserMediaClientOptions): MediaApi`. `inspect` returns `{ isFile: true, size: blob.size }`. `upload` maps errors exactly as `upload-manager.ts` does.

- [ ] **Step 1: Write the failing tests:**
  - `hashBlob matches hashFile`: 9 MiB + 3 bytes of random data written to a temp file; `hashBlob(new Blob([bytes]), 4 MiB)` equals `hashFile(path)`.
  - `readBlobChunk matches readChunk` for the last, short chunk.
  - `uploads a blob end to end`: `fakeZlM3()` + `createBrowserMediaClient`; the coordinator sees `uploaded(id, mediaId)` and the fake holds bytes equal to the blob's.
  - `a missing blob fails as E_ATTACHMENT_UNREADABLE`.
- [ ] **Step 2:** run the file → FAIL.
- [ ] **Step 3: Implement** both files. Share the coordinator wiring with `upload-manager.ts` by extracting a private `coordinatorFor(...)` helper if the two would otherwise repeat the `createAttachmentCoordinator({...})` block.
- [ ] **Step 4:** `pnpm vitest run tests/unit/chat` → PASS. `pnpm web:build` → OK, and the built worker bundle contains no `node:` import (`grep -l "node:" .run/web-chat/client/assets/*.js` → no output).
- [ ] **Step 5: Commit** `feat(chat): browser upload manager reads chunks from a Blob and hashes it in slices`

---

### Task 4: Session wiring takes a platform attachment wiring

**Files:**
- Modify: `src/chat/session-wiring.ts`, `src/chat/runtime.ts`
- Test: `tests/unit/chat/session-wiring.test.ts` (or the existing file that covers `createSessionResources`)

**Interfaces:**
- Produces: `AttachmentWiring<S extends SourceRegistry>` with
  `sources(): S`,
  `inspect(sources: S, isCurrent: () => boolean): SessionResources['inspectAttachment']`,
  `createUploads(deps: SessionUploadDeps<S>): UploadManager`,
  `mediaBase(raw: string | undefined): string | null`.
  `SessionUploadDeps<S> = { user: string; device: string; sources: S; engine: UploadManagerDeps['engine']; log: Logger; isCurrent(): boolean; progress(id: string, done: number, total: number): void; schedule: UploadManagerDeps['schedule']; now(): number }`.
- The desktop runtime's wiring builds `UploadManagerDeps` inside its `createUploads` from its own `createMediaClient`, `uploadFile`, `hashFile`, `statFile`; its `mediaBase` is `mediaBaseUrl`. `makeMedia`, `upload`, `hash`, `statFile` leave `AttachmentWiring`.
- `conn.mediaBase = state === 'syncing' ? attachments.mediaBase(mediaUrl) : null`.

- [ ] **Step 1: Write the failing tests:**
  - `media base comes from the wiring`: a wiring whose `mediaBase` returns `'/api'` gets `kick('/api')` on syncing.
  - `a 401 from media fails the upload without retrying`: an upload that gets `MediaError('session_ended', 401)` ends as `{ ok: false, retryable: false, reason: 'session_ended' }` with one attempt, and the wiring calls `onSignedOut`.
  - `two sends of one blob both finish` (same sha256 → same mediaId, two messages go out).
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm vitest run` (whole unit suite) → PASS. `pnpm tsc --noEmit -p .` → clean.
- [ ] **Step 5: Commit** `refactor(chat): session wiring takes the platform's attachment wiring and media base`

---

### Task 5: Worker accepts files, persists them, reports progress

**Files:**
- Modify: `src/shared/domain/chat-view.ts`, `src/shared/web-chat.ts`, `src/shared/web-worker-protocol.ts`
- Modify: `src/chat/browser-runtime.ts`, `src/chat/application/web-session.ts` (the other `ChatViewMessage` producer)
- Modify: `src/renderer/features/chat/adapters/web/worker-api.ts`
- Test: `tests/unit/chat/browser-runtime.test.ts`, `tests/web/worker-api.test.ts`

**Interfaces:**
- `ChatViewMessage.state`: `'sent' | 'uploading' | 'pending' | 'failed'`.
- `ChatViewMessage.attachment`: `ChatAttachment | null` (the `{ mediaId: string | null; name; size; kind }` shape from `@shared/ipc/channels/chat`; `kind = attachmentKind(mime)`). `mapSent` fills it from `StoredAttachment`; `mapPending` from `OutboxAttachment` with `mediaId ?? null`.
- `ChatViewAction` and `WorkerAction` gain `{ type: 'sendFile'; convId: number; body: string; requestKey: string; file: File }` (`body` may be empty; schema: `z.instanceof(Blob)` plus `name`/`size`). `ToWorker` carries it unchanged (structured clone).
- `FromWorker` gains `{ type: 'progress'; clientMsgId: string; done: number; total: number }`.
- `browser-runtime.ts`: one `BlobSourceRegistry` per `Holding` (`h.sources`), used by every `openIndexedDbStore` call and returned by the browser `AttachmentWiring.sources()`. `inspect` returns the file when `h.sources.resolve(source)?.size === file.size`. `mediaBase(raw)` returns `'/api'` when `mediaBaseUrl(raw) !== null`, else null. `createUploads` is `createBrowserUploadManager` with `createBrowserMediaClient`. `sendFile` registers the `File`, then `application.execute({ op: 'attach', ..., file: { source, name, size, mime: mimeForName(name) } })`. `uploadProgress` from the session goes to the page as `progress`.
- Reply errors: `'E_MEDIA_UNAVAILABLE'`, `'E_ATTACHMENT_UNREADABLE'`, `'E_ATTACHMENT_NOT_SAVED'` (the error codes, so the page maps them through `chatMessageFor`).

- [ ] **Step 1: Write the failing tests** in `browser-runtime.test.ts` (fake IDB as the file already uses):
  - `a sendFile persists the blob before the upload starts`: the outbox row in IDB has `attachment.blob` with the file's bytes when the first `start` reaches the fake media API.
  - `a restored outbox resumes`: close the runtime mid-upload, open a new one on the same IDB; the upload completes and only missing chunks are sent.
  - `discard deletes the blob` and `a sent message deletes the blob`.
  - `a quota error refuses the send and keeps nothing`: the store's put rejects with `QuotaExceededError`; reply `{ ok: false, error: 'E_ATTACHMENT_NOT_SAVED' }`, outbox empty, no `uploading` row in the next delta.
  - `progress reaches the page` as `{ type: 'progress', ... }`.
  - `received messages carry the attachment`: a `StoredMessage` with an image attachment maps to `{ mediaId, name, size, kind: 'image' }`.
  - In `worker-api.test.ts`: `sendFile posts the File untouched`, and the `FromWorker` schema accepts `progress` and the new message shape.
- [ ] **Step 2:** run both files → FAIL.
- [ ] **Step 3: Implement.** Where the quota error surfaces depends on the store's write path. Find it from the failing test, and make `execute` throw a `SessionFailure` the Worker maps to `E_ATTACHMENT_NOT_SAVED`.
- [ ] **Step 4:** `pnpm vitest run` → PASS.
- [ ] **Step 5: Commit** `feat(web): the chat Worker queues files from the page and reports upload progress`

---

### Task 6: Page — attach button, inline media, Download

**Files:**
- Modify: `src/renderer/features/chat/presentation/utils/attachment-display.ts` (`webMediaUrl`, `displayFor` takes a resolver)
- Modify: `src/renderer/features/chat/presentation/components/AttachmentView.tsx`, `thread/MessageRow.tsx`, `thread/MessageList.tsx` only if props need threading
- Modify: `src/renderer/features/chat/presentation/utils/thread-message.ts` (drop `'elsewhere'`), `utils/ui-copy.ts` (`E_ATTACHMENT_NOT_SAVED`)
- Modify: `src/renderer/features/chat/application/browser-chat.ts` (`BrowserAction` `sendFile`, progress map), `src/renderer/web/BrowserThread.tsx`, `src/renderer/web/WebChat.tsx`
- Test: `tests/web/chat-attachment-view.test.ts`, `tests/web/thread-message.test.ts`, `tests/component/browser-thread-attach.test.tsx`

**Interfaces:**
- `webMediaUrl(mediaId: string): string | null` → `/api/media/${id}` for a UUID, else null.
- `displayFor(a, failed, state, urlFor: (id: string) => string | null = mediaUrl)`.
- `RowActions` gains `mediaUrl?(mediaId: string): string | null` and `saveLabel?: string`; `AttachmentView` gets `urlFor` and `saveLabel` (default `'Save as…'`). Browser: `saveLabel: 'Download'`, and `save(id)` clicks an `<a href="/api/media/{id}?download=1" download={name}>`.
- `fromChatViewMessage` → `{ kind: 'media', attachment }` whenever `m.attachment !== null`. `ThreadAttachment` becomes the media variant only; the "(open in desktop)" line in `MessageRow` goes.
- `BrowserAction` gains `{ type: 'sendFile'; file: File }`. The caption is the current draft (as on the desktop); the draft clears only on success.
- `BrowserThread` gets a hidden `<input type="file" hidden>`; `ComposerView` gets `onAttach={() => input.click()}`. On change: `file.size === 0` → `E_ATTACHMENT_UNREADABLE` copy; `file.size > MAX_UPLOAD_BYTES` → `E_ATTACHMENT_TOO_LARGE` copy; neither reaches the Worker. Reset `input.value` after each pick so the same file can be picked again.
- `MessageList` on the browser gets `progress` from the coordinator's map (`ReadonlyMap<string, UploadProgress>`, keyed by `clientMsgId`, cleared when the message leaves `uploading`).

- [ ] **Step 1: Write the failing tests:**
  - `webMediaUrl` accepts a UUID and refuses `../x`; `displayFor(..., webMediaUrl)` gives `src: '/api/media/' + ID`.
  - `kind comes from mime, not name`: a `ChatViewMessage` attachment built from `{ name: 'evil.png', mime: 'image/svg+xml' }` draws as `file`.
  - `fromChatViewMessage` gives `{ kind: 'media' }` for an attachment and keeps `mediaId: null` for an uploading one.
  - Component: `the browser composer shows the attach button`; `an oversize pick is refused with "Files up to 200 MB can be sent." and posts nothing`; `an uploading row shows "Uploading… 40%" from progress 2/5`; `a file row offers Download linking to ?download=1`.
- [ ] **Step 2:** `pnpm vitest run tests/web tests/component` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `pnpm vitest run` → PASS; `pnpm tsc --noEmit -p .` → clean. The existing desktop component tests are unchanged and pass.
- [ ] **Step 5: Commit** `feat(web): attach files from the browser composer and draw attachments inline`

---

### Task 7: End to end

**Files:**
- Modify: `tests/e2e/web-worker-chat.spec.ts` (or a new `tests/e2e/web-attachments.spec.ts` reusing its harness), wiring `fakeZlM3` behind the web server's `mediaUrl` and as the fake CS's `media`
- Modify: `run.sh` / dev scripts only if they start the web server without `DESKFLOW_MEDIA_SERVER`

- [ ] **Step 1: Write the specs:**
  - `attach a photo: progress, then inline after send`: `setInputFiles` on the hidden input with a 3 MiB PNG; the row shows `Uploading…`, then an `<img>` whose `src` is `/api/media/<uuid>` and whose `naturalWidth > 0`.
  - `reload mid-upload and it finishes`: throttle the fake (its faults hook) and reload after the first chunk. The message reaches `sent`, and the fake recorded each chunk index stored once.
  - `use here mid-upload finishes in the new tab`: tab A starts, tab B clicks "Use here", the upload completes in B, and exactly one message reaches the fake CS.
  - `the desktop sees the browser's photo, and the browser sees the desktop's`: reuse `chat.spec.ts`'s `fakeServer(..., { media, onAttachment })` pattern for the cross-check.
- [ ] **Step 2:** `rm -rf .vite out .run && pnpm web:build && pnpm exec playwright test tests/e2e/web-attachments.spec.ts` → PASS. The full `pnpm e2e` has no new failures outside `reaction/*`.
- [ ] **Step 3: Commit** `test(e2e): browser attachments send, resume and draw`

---

## Calls made in this plan (for the owner)

1. **No object-URL preview of your own file while it uploads.** The spec asked for one. The desktop shows a file card with progress, and the goal is "the same send states as the desktop", so the browser shows that card too. The preview is a small follow-up if wanted.
2. **The browser media client is a sibling** (`createBrowserMediaClient`) over one shared private factory, not a flag.
3. **4 MiB hash slices.**
4. **Media is "on" in the browser only when the chat server's HELLO_OK advertises media** (as on the desktop) *and* the bridge has `DESKFLOW_MEDIA_SERVER`. Either missing means the attach button answers "This chat server does not share files right now."
5. **A 401 from `/api/media` signs out**, the same as a dead session on the chat socket.
