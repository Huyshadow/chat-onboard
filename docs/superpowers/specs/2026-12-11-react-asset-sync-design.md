# React asset sync — design (11 Dec 2026)

Status: draft for approval. The database change in §5.1 is a **proposal**; nothing is applied to
Postgres until the user approves it.

## 1. Intent

The server is the single source of truth for every react file. Today the 26 builtin reacts are
bundled into the app (`src/renderer/assets/reactions/<key>/`, filled by
`scripts/import-reaction-assets.mjs`), so a new or changed builtin needs an app release, and their
`content_sha256` is a placeholder of 64 zeros. After this change the app ships **no** react files:
it syncs the catalogue, downloads each part once, checks its sha256, and keeps it on the device.

## 2. Goals, non-goals, anti-goals

Goals
- Builtins come from the server: a new builtin or a replaced file is a server change + catalogue
  rev, no app release.
- Each part is downloaded once per (react, rev), checked against its real sha256, stored on the
  device and reused offline.
- The picker and pills look right within seconds of the first sync; animations follow in the
  background.
- Retired or deleted reacts disappear from the picker but still draw on old messages, on this
  device and on a new one.
- Web and desktop both.

Non-goals
- Vendor accounts, packs and the vendor upload UI (2026-12-04 vendor design) — later; this design
  is the download path they will reuse.
- CDN. Later it only changes the download address (see `reports/CDN for reaction assets.md`).
- Evicting downloaded parts from the device.

Anti-goals (a failure even if it "works")
- A file whose bytes do not match its sha256 is drawn.
- A tap waits on the network: until the animation part is on the device, the tap shows the still.
- Two parts finishing at once overwrite each other's local path.
- Any bundled react file left in the build as a hidden fallback.

## 3. Constraints

- Existing catalogue API stays: `GET /reacts?since_rev=&keys=`, `GET /reacts/{key}`, rev +1 on
  replace, `deleted` hides in picker (`backend/internal/contract/proto/reacts.go`,
  `frontend/src/chat/application/reactions/react-catalogue.ts`).
- Files travel through the existing `GET /media/{media_id}` route and `CanReadMedia`.
- Already-applied migrations are immutable: the change is a new migration (next free number,
  008 at time of writing).
- No direct Postgres change without the user's approval.
- Receive-storm / KR1 timing work must not get worse: the download queue must not compete with
  animation frames on the main thread.

## 4. Approaches considered

When the app downloads each part (picked: **C**, 11 Dec).

- **A. Everything at sync.** Simple, fully offline after first sync; ~25 MB (26 × ~1 MB) before
  anything animates, and a replace refetches all parts.
- **B. Each part on first need.** Smallest download, but the first tap of each react plays late or
  not at all — conflicts with the receive-storm and KR1 work.
- **C. Stills first, animations in the background (picked).** The sync fetches every `idle` part
  at once so picker and pills draw; a background queue then fetches animation parts a few at a
  time; a react a pill needs right now jumps to the front; until its part arrives the tap shows
  the still. Same bytes as A, usable almost immediately.

First launch with no network: no bundled starter set (rejected because the server is the only
source); pills and picker show the existing placeholder until the stills arrive.

## 5. Decided design

### 5.1 Server data (proposed migration 008, needs approval)

- `reacts.parts jsonb NOT NULL DEFAULT '{}'`: `{ "<part>": { "media_id": text, "sha256": text,
  "bytes": int } }`, parts ∈ `idle` (required for a published react), `hover`, `center`, `around`,
  `effect`, `activate`. One JSON column instead of a `react_parts` table — no join.
- GIN index on `parts` (`jsonb_path_ops`) so `CanReadMedia` can answer "is this media a part of a
  react the caller can see" with a containment query.
- `content_sha256` becomes the hash of the sorted `part:sha256` lines (one value that changes when
  any part changes); the 64-zero placeholder disappears.
- `static_path` / `animation_path` stay for older clients during the change and are filled from
  `parts` (`media/<idle media_id>`).
- *(My call)* Custom reacts move into `parts` too, so there is one download path: the migration
  backfills `still_media_id` → `idle` and the custom file → `center` (a single custom Lottie plays
  as the landing animation). The existing custom-still download in `react-catalogue.ts` is
  replaced by the queue.
- Replace keeps today's row model *(answered by the schema)*: a changed file is a new
  `(react_key, asset_version)` row, the old row is retired; `CatalogueReact.rev` is that version.
  Old messages point at the old `react_id`, whose parts stay readable.

### 5.2 Server behaviour

- `chat reacts load <manifest.json>` (the existing loader) gains a `parts` map per react. It writes
  each part as a **complete** media row owned by the system user, puts the bytes in the blob store
  directly, and skips the upload scan/preview jobs *(my call: operator-supplied files, not user
  uploads)*. It writes `parts` and the real hashes, and a changed file makes a new
  `asset_version` row (above) and bumps the catalogue rev. The manifest is generated from the same
  Telegram stand-in set `import-reaction-assets.mjs` reads today.
- *(My call)* The loader runs in dev setup (`scripts/` start/reset), in backend test fixtures and in
  the live e2e harness. Between migration 008 and the first loader run the app shows placeholders,
  which is acceptable on dev.
- `CatalogueReact` gains `parts: {part: {media_id, sha256, bytes}}`.
- `CanReadMedia` allows any media that is a part of a builtin (published or retired) and of a
  custom react the caller can see. Retired builtins stay readable so old messages draw on a new
  device.

### 5.3 Client data

- SQLite `reacts` gains `parts TEXT NOT NULL DEFAULT '{}'`: the server's parts JSON plus
  `local_path` per part once downloaded. IndexedDB `reacts` records gain the same `parts` field.
- A download writes only its own part: `UPDATE reacts SET parts = json_set(parts,
  '$.<part>.local_path', ?) WHERE react_key = ? AND rev = ?` — never read-modify-write; the `rev`
  guard drops a download that finished after a replace.
- A sync that brings a new rev replaces `parts` (local paths cleared) so the queue fetches again.

### 5.4 Client behaviour

- `sync()` (login / back online, already wired): upsert the delta, then enqueue every missing
  `idle` at high priority and every missing animation part at low priority.
- Download queue: a few at a time (start at 3), runs off the animation hot path, retries with
  backoff on network errors, pauses while offline. `need(key)` (a pill or the picker shows the
  react) moves that react's parts to the front.
- Each download: `GET /media/{media_id}`, size ≤ `bytes` and ≤ 10 MB, sha256 must match, format
  check (idle = PNG/WebP, animation = Lottie JSON); a mismatch drops the bytes and logs.
- Formats *(my call)*: the server holds the Lottie set only — `idle` PNG/WebP, animation parts
  Lottie JSON. The SVG set and the baked sprite sheets stay bench-only (`REACTION_BENCH=1` builds),
  generated locally as today, and never ship in a normal build.
- CSP: desktop already allows `media:` and `blob:` in `img-src`; parts are served the same way
  (desktop through the `media:` protocol, web through `blob:` object URLs). ThorVG workers receive
  the Lottie JSON as data, not a URL, so no `connect-src` change *(builder confirms for web)*.
- Storage: files keyed by sha256 so identical bytes are stored once — desktop under
  `userData/reacts/<sha256>`, web in an IndexedDB blob store; the renderer gets a URL per part
  (file URL / object URL).
- Renderer: `reaction-assets.ts` stops using `import.meta.glob` and reads parts from the catalogue
  store; a part without `local_path` plays as the still (or placeholder without idle).
- The bundled `src/renderer/assets/reactions` and its import script step leave the app build
  (the script stays only as the loader's source preparer, if still useful).

### 5.5 Sequence (login → download → pill)

```
1. Login / back online
   catalogue → GET /reacts?since_rev=<rev> → {reacts[…parts], rev}
   catalogue → upsert rows (new rev: parts replaced, local_path cleared); save cursor
   catalogue → queue: every missing idle = HIGH, every missing animation part = LOW
   pills     ← onReady: no local_path → placeholder
2. Queue drains, HIGH first, 3 at a time
   queue → GET /media/{media_id}   (server: CanReadMedia — part of a react I can see?)
   queue: size ≤ bytes, sha256 match, format check; mismatch → drop, log, retry later
   queue: save file by sha256; json_set(parts, '$.<part>.local_path', p) WHERE key AND rev
          (stale rev → 0 rows → dropped)
   pills ← onReady: still drawn
3. Pill shown / tap before the animation part arrived
   pill → need(key) → that react's parts to the FRONT
   tap  → plays the still now, no network wait; next tap animates once the part is saved
4. Replace (rev + 1) → next sync replaces parts → only that react re-queued;
   same sha256 already stored → no fetch
5. Retire / delete → hidden in picker; files and local_path kept; on a fresh device
   need(key) → GET /reacts/{key} → download as in 3
```

## 6. Testing / done

- Backend: migration test, loader test (real hashes, rev bump on change only), `CanReadMedia` for
  builtin/retired/custom parts, catalogue returns `parts`.
- Client unit: queue priority and `need()` bump, sha256 mismatch rejected, concurrent `json_set`
  on two parts keeps both, rev guard drops a stale download, offline pause/resume.
- Live e2e: clean install, no bundled files; first sync → picker draws stills, tap before the
  animation arrives shows the still, after the queue drains a tap animates; replace a builtin on
  the server → app refetches only that react; retire → hidden in picker, still drawn on an old
  message on a fresh device. KR1 and bench:storm unchanged.

## 7. Left to the builder

- Queue concurrency and backoff numbers (start at 3 parallel, tune with the bench).
- Exact system-user id for builtin media.
- Whether `static_path` / `animation_path` can be dropped in a later migration.
