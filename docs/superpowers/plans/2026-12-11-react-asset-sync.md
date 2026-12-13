# React asset sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** React files come from the server (all 26 builtins + custom), downloaded once per part, sha256-checked and stored on the device; only the 6 bar reacts stay bundled in the app.

**Architecture:** Server: `reacts.parts` jsonb lists each part's `media_id/sha256/bytes`; the loader writes part bytes as complete media rows; `GET /media/{id}` serves them. Client: the catalogue stores the same `parts` JSON plus `local_path`; a priority download queue fetches stills first and animations in the background; files are stored by sha256. The 6 bar reacts are pre-filled storage that counts as downloaded when its sha256 matches the server.

**Tech Stack:** Go + pgx + Postgres (backend), TypeScript + Electron (node:sqlite) + browser IndexedDB/Worker (frontend), Vitest, Playwright live e2e.

**Spec:** `docs/superpowers/specs/2026-12-11-react-asset-sync-design.md` (approved 11 Dec). Read it first.

## Global Constraints

- Never run `git stash`, `git reset --hard` or `git checkout .`. Never weaken a test assertion to make it pass.
- Migration 008 is a **proposal**: write the file and its tests, run it only against the test DB (testenv). Do not apply it to the dev Postgres until the user says so.
- Already-applied migrations (001–007) are immutable.
- Bundled bar keys, exactly: `like`, `heart`, `haha`, `wow`, `sad`, `angry`.
- Part names, exactly: `idle`, `hover`, `center`, `around`, `effect`, `activate`. `idle` is required for a published react.
- Formats: `idle` = PNG or WebP; every other part = Lottie JSON. SVG and sprite sheets stay bench-only (`REACTION_BENCH=1`).
- One download ≤ the part's `bytes` and ≤ 10 MB (`MaxReactBytes`); sha256 must match; a mismatch is dropped and logged, never drawn.
- Queue: 3 parallel to start, backoff on network/5xx, paused offline, never on the animation hot path.
- After a replace, old messages draw the newest rev (one version per `react_key` on the client).
- `content_sha256` = sha256 hex of the sorted lines `"<part>:<sha256>\n"`.
- Backend env: `source` `backend/.env` from the main checkout (not in worktrees). Never print DSNs.
- Piped test output: `set -o pipefail`.

## Review Focus

1. **Replace finishing mid-download** — a part download for rev N completes after the sync stored rev N+1: must write 0 rows and the new rev's part must be queued (Task 7 test `stale rev download writes nothing`).
2. **Two parts of one react finishing together** — both `local_path`s must survive (Task 5 test `json_set keeps both parts`).
3. **Same bytes under two reacts / two revs** (e.g. replace changed only `center`) — the unchanged sha256 is not fetched again (Task 7 test `known sha256 skips the GET`).
4. **Bundled bar file vs server replace** — server sha256 differs from the bundled one: the bundled file is not drawn, the new one downloads (Task 8 test `server replace beats bundled`).
5. **Offline first launch** — no catalogue row yet: bar 6 draw from bundle, other keys show the placeholder, nothing throws (Task 8 test `bundled before first sync`, Task 10 live).

## Time estimate (11 Dec, rough, from past stacks)

About 1 working day of agent time if smooth, up to 2 if live e2e is flaky. Split into two sessions: server (Tasks 1–4), then client (Tasks 5–10).

| Task | Rough time |
|---|---|
| 1. Migration 008 | 30 min |
| 2. Loader writes part media | 45 min |
| 3. Catalogue parts + CanReadMedia | 30–45 min |
| 4. Manifest + loader in dev/e2e (needs 008 approved for dev) | 45 min |
| 5. Client parts storage | 1 h |
| 6. Part check + part files | 1 h |
| 7. Download queue | 1 h |
| 8. Bundled bar reacts | 45 min |
| 9. Renderer | 45 min |
| 10. Live e2e + KR/storm | 1.5–3 h |
| Whole-branch review + fixes | 1 h |

---

## File map

Backend (`backend/`)
- Create `migrations/008_react_parts.sql`; modify `migrations/embed.go` (embed + append to `SQL`).
- Modify `internal/domain/reaction/manifest.go` (+ `_test.go`): `Parts` per asset.
- Create `internal/core/adapters/postgres/react_parts.go` (+ `_test.go`): media rows + parts write; modify `reacts.go` `UpsertReacts`.
- Modify `cmd/chat/reacts.go`: `--media-dir` flag, blob writes.
- Modify `internal/core/application/reaction/ports.go` (`React.Parts`), `postgres/catalogue.go` (select + scan), `internal/contract/proto/reacts.go` + its mapper (`CatalogueReact.Parts`), `postgres/media.go` `CanReadMedia`.

Frontend (`frontend/`)
- Modify `src/shared/domain/chat-domain.ts` (`ReactPart`, `ReactRecord.parts`).
- Modify `src/db/adapters/sqlite/schema.ts` (v15, `parts` column), `src/db/adapters/sqlite/reactions.ts` (`setReactPart`), `src/shared/ipc/dal.ts`, `src/db/runtime.ts`, `src/chat/adapters/storage/dal-store.ts`, `src/chat/adapters/storage/indexeddb/catalogue-methods.ts`, `src/chat/application/reactions/reaction-cache.ts`.
- Modify `src/chat/adapters/server/reacts-api.ts`: wire `parts`, new `part(media_id, …)` download.
- Create `src/chat/application/reactions/part-check.ts` (+ test): size/sha256/format check.
- Create `src/chat/application/reactions/part-queue.ts` (+ test); modify `react-catalogue.ts` (+ test) to use it.
- Create `src/chat/adapters/media/desktop-react-parts.ts` (+ test), extend `src/main/adapters/media/media-protocol.ts` with host `r`; create `src/chat/browser-runtime/react-parts-web.ts` (+ test).
- Modify `scripts/import-reaction-assets.mjs`; create generated `src/renderer/assets/reactions/bundled.json` (gitignored like the folder).
- Modify `src/renderer/lib/reaction-anim/assets/reaction-assets.ts`, `ReactIcon.tsx`, `ReactionLottie.tsx`.
- Create `tests/e2e/reaction/live-asset-sync.spec.ts`.

---

### Task 1: Migration 008 — `reacts.parts`

**Files:** Create `backend/migrations/008_react_parts.sql`; Modify `backend/migrations/embed.go`; Test `backend/internal/core/adapters/postgres/migrate_test.go`

**Interfaces:** Produces column `reacts.parts jsonb NOT NULL DEFAULT '{}'`, index `reacts_parts` (GIN `jsonb_path_ops`).

- [ ] **Step 1: Failing test** `TestMigrate008ReactParts`: after `Migrate`, (a) `parts` exists and defaults to `{}`; (b) a custom react inserted with `still_media_id = S, media_id = F` before 008 (apply `migrations.SQL` minus the 008 suffix, insert, then full `Migrate`) has `parts = {"idle":{"media_id":S,...},"center":{"media_id":F,...}}` with `sha256`/`bytes` copied from the `media` rows; (c) `Migrate` twice is a no-op (idempotent like 007).
- [ ] **Step 2: Run** `cd backend && go test ./internal/core/adapters/postgres -run TestMigrate008 -v` → FAIL (no column).
- [ ] **Step 3: Write 008** — `ALTER TABLE reacts ADD COLUMN IF NOT EXISTS parts jsonb NOT NULL DEFAULT '{}'`, `CREATE INDEX IF NOT EXISTS reacts_parts ON reacts USING gin (parts jsonb_path_ops)`, backfill only rows where `owner_id IS NOT NULL AND parts = '{}'` joining `media` for sha256/size. Embed as `ReactParts`; append after `MoreBuiltinReacts` in `SQL`.
- [ ] **Step 4: Run** the test → PASS; `go test ./internal/core/adapters/postgres/...` → PASS.
- [ ] **Step 5: Commit** `feat(reacts): migration 008 — reacts.parts jsonb (proposal, not applied to dev)`.

### Task 2: Manifest parts + loader writes part media

**Files:** Modify `internal/domain/reaction/manifest.go` (+test), `internal/core/adapters/postgres/reacts.go`; Create `internal/core/adapters/postgres/react_parts.go` (+test); Modify `cmd/chat/reacts.go` (+`reacts_test.go`)

**Interfaces:**
- Produces `type Part struct { File string; SHA256 string; Bytes int64; MediaID uuid.UUID }` and `Asset.Parts map[string]Part` (domain). Manifest entry: `"parts": {"idle": {"file": "like/idle.webp", "sha256": "…", "bytes": 1234}, …}` — `file` relative to the manifest's directory.
- Produces `func PartsHash(parts map[string]Part) string` (domain) — the `content_sha256` rule.
- Produces `func (p *Pool) UpsertReacts(ctx, as []reaction.Asset) error` unchanged signature, now also writes `parts` and one `media` row per part: `id = MediaID`, `owner = 'system'`, `sha256`, `size = Bytes`, `mime` (`image/webp`|`image/png`|`application/json`), `name = <key>-<part>`, `chunk_size = Bytes`, `complete = true`; `ON CONFLICT (owner, sha256) DO NOTHING` and reuse the existing id (identical bytes → one media row).
- Produces `reactsLoad(ctx, st, blobs media.Blobs, path, out)`; `chat reacts load [--media-dir DIR] <manifest>` (default `env CHAT_MEDIA` or `.run/media`, same as core).

- [ ] **Step 1: Failing tests**
  - `TestParseManifestParts`: unknown part name → error `reacts[0].parts: "sparkle" is not a part`; missing `idle` on a non-retired entry → `reacts[0].parts.idle: is required`; bad sha256 → error naming the part; `PartsHash` of `{idle:a, center:b}` equals sha256 of `"center:b\nidle:a\n"`.
  - `TestUpsertReactsParts` (postgres): load v1 with 2 parts → `parts` JSON has both with media ids, `content_sha256 = PartsHash`, media rows `complete = true`; loading the same manifest again changes nothing (rev, created_at unchanged); two reacts sharing one file's bytes → one media row.
  - `TestReactsLoadWritesBlobs` (cmd): after load, `blobs.Open(mediaID)` returns the file's bytes; a file whose bytes don't match its manifest sha256 → error and nothing loaded.
- [ ] **Step 2: Run** `go test ./internal/domain/reaction ./internal/core/adapters/postgres ./cmd/chat -run 'Parts|WritesBlobs' -v` → FAIL.
- [ ] **Step 3: Implement.** Blob write per part = `PutChunk(ctx, id, 0, file, bytes, accept)` then `Assemble(ctx, id, 1, accept)` (the existing durable path); blobs first, then the one DB transaction, so a crashed load leaves only orphan files, never a row without bytes. `static_path` is filled as `media/<idle media_id>`, `animation_path` as `media/<center media_id>` or NULL; `renderer = 'lottie'` when any animation part exists, else `'png'`.
- [ ] **Step 4: Run** the tests → PASS; `go test ./...` in backend → PASS.
- [ ] **Step 5: Commit** `feat(reacts): loader writes part media and reacts.parts`.

### Task 3: Catalogue returns parts; CanReadMedia allows builtin parts

**Files:** Modify `internal/core/application/reaction/ports.go`, `internal/core/adapters/postgres/catalogue.go`, `internal/contract/proto/reacts.go`, the `CatalogueReactToContract` mapper, `internal/core/adapters/postgres/media.go`; Tests beside each.

**Interfaces:**
- Produces `React.Parts map[string]PartRef` with `type PartRef struct { MediaID, SHA256 string; Bytes int64 }`.
- Produces wire `CatalogueReact.Parts map[string]ReactPart` `json:"parts"`, `ReactPart{MediaID string json:"media_id"; SHA256 string json:"sha256"; Bytes int64 json:"bytes"}` — always an object, never null.

- [ ] **Step 1: Failing tests**
  - `TestCatalogueParts`: `Catalogue` and `ReactByKey` return the loaded parts; HTTP `GET /reacts` JSON has `"parts":{"idle":{"media_id":…}}`, and `"parts":{}` for a row without parts.
  - `TestCanReadMediaBuiltinParts`: any user can read an `idle` and a `center` media of a published builtin and of a **retired** builtin version; cannot read a random `system`-owned media that is no react's part; custom-part rule unchanged (existing tests keep passing).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Add `r.parts` to `newestReactColumns` + `scanReact`. `CanReadMedia` gains `OR EXISTS (SELECT 1 FROM reacts r WHERE r.owner_id IS NULL AND r.parts @@ format('$.*.media_id == "%s"', $1::text)::jsonpath)` — `$1` is already a parsed UUID, and `@@` with a constant jsonpath is what the `jsonb_path_ops` GIN index serves (check with `EXPLAIN` in the test). Custom reacts: the same `parts` match beside the existing `media_id/still_media_id` check.
- [ ] **Step 4: Run** → PASS; `go test ./...` → PASS.
- [ ] **Step 5: Commit** `feat(reacts): catalogue sends parts; builtin parts are readable by everyone`.

### Task 4: Manifest generation + loader in dev, fixtures and live harness

**Files:** Modify `frontend/scripts/import-reaction-assets.mjs`; dev start/reset scripts under `scripts/` that run `chat migrate`; backend `internal/testenv/testenv.go`; `frontend/scripts/test-live.sh`.

**Interfaces:**
- Produces `pnpm assets:reactions --manifest <out.json>`: writes the loader manifest for all 26 keys (ids = the existing seed UUIDs from 001/007, `version` = current + 1 when the part hashes changed, else current) and the files beside it under `.run/react-manifest/`.
- Produces `pnpm assets:reactions` (default, no flag): copies only the 6 bar keys into `src/renderer/assets/reactions/<key>/` plus `bundled.json` = `{ "<key>": { "<part>": "<sha256>" } }`.
- Produces testenv helper `LoadTestReacts(t, pool, blobs)` loading a 2-react fixture manifest (one bar key, one non-bar key) from `internal/testenv/testdata/reacts/`.

- [ ] **Step 1: Failing test** `scripts/import-reaction-assets.test.mjs` (vitest): with a fixture source dir, default mode writes exactly the 6 bar keys and a `bundled.json` whose hashes match the copied bytes; `--manifest` writes 26 entries whose `parts.*.sha256` match the files; a second `--manifest` run with unchanged files keeps every `version`.
- [ ] **Step 2: Run** `cd frontend && pnpm vitest run scripts/import-reaction-assets.test.mjs` → FAIL.
- [ ] **Step 3: Implement** the two modes; wire `chat reacts load .run/react-manifest/manifest.json` after `chat migrate` in the dev start/reset script and in `test-live.sh` before the cores start.
- [ ] **Step 4: Run** the test → PASS; run the dev reset script against a **throwaway** DB only if the user approved 008 — otherwise stop here and report.
- [ ] **Step 5: Commit** `feat(reacts): manifest for the loader; bundle only the 6 bar reacts`.

### Task 5: Client data — `parts` on `ReactRecord`, SQLite v15, IndexedDB, `setReactPart`

**Files:** Modify `src/shared/domain/chat-domain.ts`, `src/db/adapters/sqlite/schema.ts`, `src/db/adapters/sqlite/reactions.ts` (+test), `src/shared/ipc/dal.ts`, `src/db/runtime.ts`, `src/chat/adapters/storage/dal-store.ts`, `src/chat/adapters/storage/indexeddb/catalogue-methods.ts` (+test), `src/chat/application/reactions/reaction-cache.ts`, `src/chat/adapters/server/reacts-api.ts` (+test).

**Interfaces:**
- Produces `type ReactPartName = 'idle' | 'hover' | 'center' | 'around' | 'effect' | 'activate'`; `interface ReactPart { mediaId: string; sha256: string; bytes: number; localPath?: string }`; `ReactRecord.parts: Partial<Record<ReactPartName, ReactPart>>`; `CatalogueReact.parts` (same, without `localPath`).
- Produces `ReactionCache.setReactPart(reactKey: string, rev: number, part: ReactPartName, localPath: string): Promise<boolean>` (false = 0 rows: rev moved or row gone). `setReactStill` is removed with its DAL channel.
- `upsertReacts` keeps stored `localPath`s when the incoming rev equals the stored rev, and drops them when it differs.

- [ ] **Step 1: Failing tests**
  - sqlite `reactions.test.ts`: `json_set keeps both parts` — two `setReactPart` calls on the same key (different parts) both survive; `stale rev writes nothing` — `setReactPart(k, 1, …)` after `upsertReacts` stored rev 2 returns false; `same-rev upsert keeps local paths`, `new-rev upsert clears local paths`.
  - indexeddb `catalogue-methods.test.ts`: the same four cases.
  - `reacts-api.test.ts`: wire `parts` parsed to `CatalogueReact.parts`; an unknown part name or a non-64-hex sha256 in the wire → `ReactsError('unavailable')`.
- [ ] **Step 2: Run** `pnpm vitest run src/db/adapters/sqlite/reactions.test.ts src/chat/adapters/storage/indexeddb src/chat/adapters/server/reacts-api.test.ts` → FAIL.
- [ ] **Step 3: Implement.** SQLite: `SCHEMA_VERSION = 15` (rebuild path, no migration — see the schema comment), `parts TEXT NOT NULL DEFAULT '{}'`; `setReactPart` = `UPDATE reacts SET parts = json_set(parts, '$.' || ? || '.localPath', ?) WHERE react_key = ? AND rev = ? AND json_type(parts, '$.' || ?) IS NOT NULL`. IndexedDB: one `readwrite` tx get→check rev→put (a single IDB tx is atomic per store, so this is the json_set equivalent).
- [ ] **Step 4: Run** → PASS; `pnpm typecheck` → only the 14 known errors from #309, none new.
- [ ] **Step 5: Commit** `feat(reacts): client stores parts JSON; setReactPart writes one part`.

### Task 6: Part check + part file stores (desktop, web)

**Files:** Create `src/chat/application/reactions/part-check.ts` (+test), `src/chat/adapters/media/desktop-react-parts.ts` (+test), `src/chat/browser-runtime/react-parts-web.ts` (+test); Modify `src/main/adapters/media/media-protocol.ts` (+test), `src/chat/adapters/server/reacts-api.ts`.

**Interfaces:**
- Produces `checkPart(part: ReactPartName, expected: { sha256: string; bytes: number }, body: Uint8Array): 'ok' | 'too_big' | 'sha256' | 'format'` — idle: PNG or WebP magic; others: `JSON.parse` succeeds and has numeric `v`, `fr`, `ip`, `op` (Lottie).
- Produces `ReactsApi.part(mediaId: string, maxBytes: number): Promise<Uint8Array>` (reads capped at `min(bytes, 10 MB)`; replaces `still()`).
- Produces `interface ReactPartFiles { has(sha256: string): Promise<boolean>; save(sha256: string, bytes: Uint8Array): Promise<string /* localPath */>; url(localPath: string): string; text(localPath: string): Promise<string> }`.
  - Desktop: files at `userData/reacts/<sha256>` (write to `<sha256>.tmp` then rename); `localPath = 'r/<sha256>'`; `url` = `media://r/<sha256>` served by the media protocol's new host `r` (sha256 checked against `^[0-9a-f]{64}$`, `Cache-Control: immutable`); `text` goes through a preload IPC read, because `media:` bytes are not script-readable (no `corsEnabled`, by design).
  - Web: Cache Storage cache `chat-react-parts`, key `/react-parts/<sha256>` (a path no route answers; never a token or media id), the Response keeps the part's Content-Type; `url` = object URL made once per sha256; `text` = `blob.text()`. Chosen over an IndexedDB store (12 Dec): request/response storage with no DB version/upgrade/transaction code; same quota and eviction (an evicted part is downloaded again). No `caches` outside a secure context → no part store, pills draw the placeholder.

- [ ] **Step 1: Failing tests** — `part-check.test.ts`: one byte over → `too_big`; flipped byte → `sha256`; GIF for idle → `format`; `{"v":"5"}` → `format`; a real fixture `.webp` and Lottie → `ok`. `desktop-react-parts.test.ts`: save then `has` true; two concurrent saves of the same sha256 leave one complete file; `media-protocol.test.ts`: `media://r/<bad>` → 404, `media://r/<sha>` serves the file. `react-parts-web.test.ts` (in-memory Cache Storage, `tests/helpers/fake-caches.ts`): save/has/text round trip, `url` stable for the same sha256.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** per the interfaces; desktop CSP already allows `media:` in `img-src` — no CSP change. Remove the old `react-stills` paths and `ReactStillUrls` only after Task 7 switches the callers (same commit as Task 7 if simpler).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(reacts): part check and sha256-keyed part files on desktop and web`.

### Task 7: Download queue in the catalogue

**Files:** Create `src/chat/application/reactions/part-queue.ts` (+test); Modify `src/chat/application/reactions/react-catalogue.ts` (+test), `src/chat/session-wiring.ts`, `src/chat/browser-runtime/session-resources.ts`.

**Interfaces:**
- Consumes `checkPart`, `ReactsApi.part`, `ReactPartFiles`, `setReactPart` (Tasks 5–6).
- Produces `createPartQueue(deps: { fetch(mediaId, maxBytes): Promise<Uint8Array>; files: ReactPartFiles; store: Pick<ReactionCache,'setReactPart'>; online(): boolean; onOnline(cb: () => void): () => void; log; concurrency?: number /* 3 */; backoffMs?: (attempt: number) => number /* 1 s × 2^n, max 60 s */; onSaved(reactKey: string): void })` returning `{ enqueue(reactKey, rev, part, ref, priority: 'high' | 'low'): void; front(reactKey: string): void; settled(): Promise<void>; stop(): void }`.
- `ReactCatalogue.need(key)` now also calls `queue.front(key)`; `sync()` enqueues every part without `localPath`: `idle` high, the rest low. `need()` for an unknown key: `byKey` → upsert → `idle` at the front, the rest low (404 remembered until the next sync, as today).
- Order within a priority: `front()`ed keys first, then FIFO. A job for (key, rev, part) is deduped.

- [ ] **Step 1: Failing tests** (`part-queue.test.ts`, fake timers):
  - `high before low`, `never more than 3 at once`, `front() jumps the line`.
  - `known sha256 skips the GET`: `files.has` true → no `fetch`, `setReactPart` still called.
  - `sha256 mismatch is dropped`: no `save`, no `setReactPart`, one `chat.react_part_rejected` warn, retried with backoff.
  - `offline pauses, onOnline resumes`.
  - `stale rev download writes nothing`: `setReactPart` returns false → no `onSaved`.
  - `react-catalogue.test.ts`: sync queues idle high + animations low; `need()` on a stored key with missing parts calls `front`; unknown key → byKey → idle at the front; 404 key not asked again until next sync.
- [ ] **Step 2: Run** `pnpm vitest run src/chat/application/reactions` → FAIL.
- [ ] **Step 3: Implement**; `onSaved` → `refresh()` (debounced to one per animation frame-free tick, e.g. `queueMicrotask` batch) so a burst of saves is one `onReady`. Wire desktop + web in `session-wiring.ts` / `session-resources.ts`; delete `still()`, `setReactStill`, `react-stills`, `ReactStillUrls` and their tests.
- [ ] **Step 4: Run** → PASS; `pnpm test` → PASS; `pnpm typecheck` → no new errors.
- [ ] **Step 5: Commit** `feat(reacts): priority part download queue (stills first, animations in background)`.

### Task 8: Bundled bar reacts count as downloaded

**Files:** Modify `src/renderer/lib/reaction-anim/assets/reaction-assets.ts` (+test), `react-catalogue.ts` (+test).

**Interfaces:**
- Produces `bundledPart(key: string, part: ReactPartName): { url: string; sha256: string } | null` (from the glob + `bundled.json`; non-null only for the 6 bar keys).
- Catalogue: before enqueueing a part, if `bundledPart(key, part)?.sha256 === ref.sha256` → `setReactPart(key, rev, part, 'bundled:<key>/<part>')`, no download.
- Produces `partUrl(record: ReactRecord, part: ReactPartName): string | null` — `localPath` `bundled:` → the bundled URL; otherwise `files.url(localPath)`; no `localPath` but no catalogue row at all and a bundled part exists → bundled URL (first launch before sync); else null.

- [ ] **Step 1: Failing tests:** `bundled before first sync` — empty catalogue, `partUrl` for `like/idle` = bundled URL, for `fire/idle` = null; `bundled matches server` — sync with equal sha256 → no fetch, `localPath` starts with `bundled:`; `server replace beats bundled` — server sha256 differs → queued fetch, and `partUrl` returns null (still placeholder) until it is saved, never the bundled URL.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**; the glob keeps `!*.sprite.*` and now reads `bundled.json` eagerly.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(reacts): the 6 bundled bar reacts count as downloaded when the server hash matches`.

### Task 9: Renderer draws from parts

**Files:** Modify `ReactIcon.tsx`, `ReactionLottie.tsx` (+ their tests), `src/renderer/lib/reaction-anim/bench/load-bench.ts` (bench keeps the bundled glob for `like` only).

**Interfaces:** Consumes `partUrl` (Task 8), `ReactPartFiles.text` (Task 6) for Lottie JSON handed to the ThorVG worker as data.

- [ ] **Step 1: Failing tests:** `ReactIcon` draws `partUrl(idle)` and the placeholder when null; `ReactionLottie` with no `localPath` for the clip plays nothing and leaves the still (no network wait, no throw); with a `localPath` it passes the JSON text to the renderer.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `pnpm test` → PASS.
- [ ] **Step 5: Commit** `feat(reacts): pills and picker draw downloaded parts`.

### Task 10: Live e2e + KR check

**Files:** Create `tests/e2e/reaction/live-asset-sync.spec.ts`.

- [ ] **Step 1: Write** the spec (web + desktop via `OKR_CLIENT`): (1) clean profile, network blocked → bar 6 draw and animate, `fire` shows the placeholder; (2) network on → within 5 s every picker react has a still; tap `fire` before its `activate` arrives → still shown, no wait; after `settled` a tap animates; (3) server-side reload of `fire` with a changed `center` → only `fire/center` is fetched (count `GET /media` requests); (4) retire `fire` → gone from the picker, still drawn on an old message in a fresh profile.
- [ ] **Step 2: Run** clean build first (`rm -rf .vite out .run`), then `set -o pipefail; bash scripts/test-live.sh ui tests/e2e/reaction/live-asset-sync.spec.ts | tail -40` → PASS on web and desktop.
- [ ] **Step 3: Run** `pnpm test:live:clear` and `bench:storm` → unchanged vs main (report numbers).
- [ ] **Step 4: Commit** `test(reacts): live asset sync e2e`.

---

## Part 2 (13 Dec): spec §8 — CDN-shaped local origin, on demand, retry rules, cleanup

Read spec §8 first. Same Global Constraints. No new migration: builtin parts drop `media_id` inside the `parts` JSON.

| Task | Status 13 Dec | Rough time |
|---|---|---|
| 11. On-demand `want` + fallback burst | Code done, uncommitted; 3 broken tests fixed; full unit suite 3290/3290 | commit only |
| 12. `/assets/reacts/<sha>` route + loader writes the asset dir | Not started | 1 h |
| 13. Client fetches builtins from `assetRoot`, one lane per origin | Not started | 1 h |
| 14. Retry rules (§8.5) | Not started | 1 h |
| 15. Brake on custom parts (§8.6) | `IsReactPart` + test written, uncommitted | 45 min |
| 16. Startup cleanup (§8.7) | Not started | 45 min |
| 17. Live e2e update | Not started | 1–2 h |

### Task 11: Commit on-demand `want` + fallback burst

- [ ] Review the uncommitted diff (catalogue `want`, `ToWorker.wantReactPart`, desktop IPC, `part-source.ts`, `fallback-burst.ts`); keep the 3 test fixes (`worker-gate`, `web-chat-worker` fakes, `browser-runtime` "page wants" test).
- [ ] `pnpm test` → PASS; `pnpm typecheck` → only the known `members` errors from #309.
- [ ] Commit `feat(reacts): download parts on demand; generic burst when a clip is missing` (frontend files only; leave the backend `IsReactPart` diff for Task 15).

### Task 12: Static asset route + loader writes builtin parts to the asset dir

**Files:** Create `backend/internal/core/adapters/http/assets/assets.go` (+test); modify the core router, `cmd/chat/reacts.go` (+test), `internal/core/adapters/postgres/react_parts.go`, `postgres/media.go` (drop the builtin branch of `CanReadMedia`).

**Interfaces:** `GET /assets/reacts/{sha256}` per spec §8.2; env `CHAT_ASSET_DIR` (default `.run/assets`). Loader: builtin part → file `CHAT_ASSET_DIR/reacts/<sha256>` (tmp + rename), `parts.<p> = {sha256, bytes}` with no `media_id`, no media row; custom parts unchanged.

- [ ] Failing tests: route serves bytes with `public, max-age=31536000, immutable`, `ETag`, `Access-Control-Allow-Origin: *`, right Content-Type, no auth; non-hex / `..` → 404; loader writes the file and no media row; `CanReadMedia` no longer allows a builtin part.
- [ ] Implement → PASS; `go test ./...` → PASS.
- [ ] Commit `feat(reacts): builtin parts are static files by sha256 under /assets`.

### Task 13: Client fetches builtins from the asset root

**Files:** `src/chat/adapters/server/reacts-api.ts` (+test), `part-queue.ts` (+test), `react-catalogue.ts`, session wiring (desktop + web), `src/shared/domain/chat-domain.ts` (`ReactPart.mediaId` optional).

**Interfaces:** `assetRoot` config (default `<core origin>/assets`); `ReactsApi.asset(sha256, maxBytes)` with no auth/device headers and `credentials: 'omit'`; queue lane key = origin (`assets` | `media`).

- [ ] Failing tests: builtin part (no `mediaId`) → `asset()` with no `Authorization`; custom → `part(mediaId)`; wire `parts` without `media_id` parses.
- [ ] Implement → PASS. Commit `feat(reacts): builtin parts download from the asset root without auth`.

### Task 14: Retry rules (spec §8.5)

**Files:** `part-queue.ts` (+test), `reacts-api.ts` (`ReactsError.retryAfterMs` from the header).

- [ ] Failing tests (fake timers, `Math.random` stubbed): 429/503 + `Retry-After` pauses only its lane, no try used; network/5xx backoff within `[0, min(60 s, 2^(n-1) s)]`; 5th transient failure → cooldown, `want` inside it → no fetch, after it → one fetch; 4xx and `Rejected` → blocked, a new rev of the same key is fetched; success resets the counter.
- [ ] Implement → PASS. Commit `feat(reacts): retry rules — Retry-After per lane, 5 tries then cooldown, permanent errors stop`.

### Task 15: Brake on custom react parts (spec §8.6)

**Files:** existing `IsReactPart` diff; media HTTP handler (+test); config.

- [ ] Failing tests: over the in-flight cap → 503 + `Retry-After` 1–5 s; empty bucket → 429 + `Retry-After`; an attachment is never braked.
- [ ] Implement (in memory, no Redis) → PASS. Commit `feat(reacts): /media brakes custom react-part downloads with Retry-After`.

### Task 16: Startup cleanup (spec §8.7)

**Files:** `ReactPartFiles` (+`list()`, `remove(sha256)`) desktop + web (+tests), `react-catalogue.ts` (+test).

- [ ] Failing tests: orphan deleted; retired react's file and bundled part kept; the first `url()` / `want` waits until cleanup is done.
- [ ] Implement → PASS. Commit `feat(reacts): delete orphan part files at startup`.

### Task 17: Live e2e update

- [ ] Update `live-asset-sync.spec.ts` per spec §8.8 (0 bytes at sign-in, still from `/assets`, burst on a missing clip, 429 on `/assets` pauses that lane only).
- [ ] Clean build (`rm -rf .vite out .run`), run with `set -o pipefail` on web and desktop → PASS; `pnpm test:live:clear` + `bench:storm` unchanged.
- [ ] Commit `test(reacts): live asset sync e2e for the asset root and retry rules`.
