# React asset sync — design (11 Dec 2026)

Status: approved 11 Dec. The database change in §5.1 is a **proposal**; nothing is applied to
Postgres until the user approves it.

## 1. Intent

The server is the single source of truth for every react file. Today the 26 builtin reacts are
bundled into the app (`src/renderer/assets/reactions/<key>/`, filled by
`scripts/import-reaction-assets.mjs`), so a new or changed builtin needs an app release, and their
`content_sha256` is a placeholder of 64 zeros. After this change the app bundles only the 6 bar
reacts (`like`, `heart`, `haha`, `wow`, `sad`, `angry`, all parts) so the bar works on first launch
and offline. The other 20 builtins and every custom react are pulled: the app syncs the catalogue,
downloads each part once, checks its sha256, and keeps it on the device. The server still lists all
26 with real hashes, so it can replace a bar react too.

## 2. Goals, non-goals, anti-goals

Goals
- Builtins come from the server: a new builtin or a replaced file is a server change + catalogue
  rev, no app release.
- Each part is downloaded once per (react, rev), checked against its real sha256, stored on the
  device and reused offline.
- The 6 bar reacts draw and animate on first launch with no network.
- The other reacts look right in the picker and pills within seconds of the first sync; animations
  follow in the background.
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
- Any bundled react file other than the 6 bar reacts left in the build as a hidden fallback.
- A bundled file drawn when the server lists a different sha256 for that part.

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

First launch with no network: the 6 bar reacts come bundled (decided 11 Dec), so the bar works;
the other 20 show the existing placeholder until their stills arrive.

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
  Old messages point at the old `react_id`, but the client keeps one version per `react_key` (the
  newest), so after a replace **old messages draw the new picture too** (decided 11 Dec, option a).
  The old row's parts stay readable on the server; no client fetches them.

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
  `userData/reacts/<sha256>`, web in the origin's Cache Storage (`chat-react-parts`); the renderer gets a URL per part
  (file URL / object URL).
- Bundled bar reacts: the build keeps `src/renderer/assets/reactions/<key>/` for the 6 bar keys
  only, with a small generated manifest (`key → part → sha256`). *(My call)* They act as storage
  that is already full: on start the client marks a bundled part as downloaded (`local_path` = the
  bundled URL) when its sha256 equals the one the server lists, so the queue skips it. Before the
  first sync (no server row yet) the bundled parts are used as they are. If the server replaces a
  bar react, the sha256 differs and that part downloads like any other; the bundled file is no
  longer drawn.
- Renderer: `reaction-assets.ts` keeps `import.meta.glob` for the 6 bar keys only and otherwise
  reads parts from the catalogue store; a part without `local_path` plays as the still (or
  placeholder without idle).
- The other 20 builtins leave `src/renderer/assets/reactions`; the import script copies only the 6
  bar keys into the app and also prepares the loader's manifest for all 26.

### 5.5 Sequences

Same actors and style as the 4 Dec vendor-pack sequence. Two deliberate differences from it:
animation parts are **prefetched in the background** after sync (approach C, picked 11 Dec) instead of
only on need, and parts live in the `parts` JSON with files stored by sha256 instead of a
`react_parts` table. No `pack` field (vendor packs are later).

#### A. Catalogue sync (login / back online)

```mermaid
sequenceDiagram
    autonumber
    participant UI as Picker / bubble
    participant C as ReactCatalogue (client)
    participant Q as Download queue (client)
    participant LS as Local DB
    participant R as Core /reacts
    participant M as Core /media
    participant PG as Postgres

    Note over C: login or reconnect
    C->>LS: load(): stored reacts + cursor
    C-->>UI: onReady(rows), draw what is stored
    C->>R: GET /reacts?since_rev=&keys=
    R->>PG: builtins + mine (+ asked-for keys), changed after since_rev
    R-->>C: page (react_key, rev, deleted, parts: media_id + sha256 + bytes), new rev
    C->>LS: 1 tx: upsert reacts, cursor = new rev (parts replaced, local_path cleared when rev moved)
    C-->>UI: onReady(rows), new reacts show as placeholders, deleted ones leave the picker
    C->>Q: enqueue every missing idle = HIGH, every missing animation part = LOW
    loop queue drains, HIGH first, 3 at a time
        Q->>Q: same sha256 already stored? → skip the GET, go to json_set
        Q->>M: GET /media/{media_id}
        M->>PG: CanReadMedia: part of a builtin (published or retired) or of a custom react I can see
        M-->>Q: 200 bytes, ETag = sha256, immutable
        Q->>Q: size ≤ bytes, sha256 match, format (idle PNG/WebP, animation Lottie JSON)
        Q->>Q: save file by sha256
        Q->>LS: json_set(parts, '$.<part>.local_path', p) WHERE key AND rev (0 rows if rev moved)
        Q-->>UI: onReady(rows), the still replaces the placeholder / the part can play
    end
    Note over Q,M: a failed part (network, 5xx, sha256 mismatch) is dropped, logged and retried with backoff; offline pauses the queue
```

#### B. Animation part needed now (hover, tap, landing)

Picker hover needs `hover`; a tap needs `activate`; a react landing on a bubble needs `center`, `around`
and `effect`.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Picker / bubble
    participant C as ReactCatalogue (client)
    participant Q as Download queue (client)
    participant LS as Local DB
    participant M as Core /media

    UI->>C: need(key)
    C->>LS: parts of (key, rev)
    alt part has local_path
        C-->>UI: local URL, play the Lottie
    else not downloaded yet
        UI->>UI: play the still now, never wait on the network
        C->>Q: move this react's parts to the front
        Q->>M: GET /media/{media_id}
        M-->>Q: 200 bytes, ETag = sha256, immutable
        Q->>Q: check sha256 and Lottie JSON, save by sha256
        Q->>LS: json_set own part only, skipped if rev moved
        Q-->>UI: ready, plays from the next hover / tap / landing
    end
```

#### C. A message carries a react this device has never seen

The existing `catalogue.need(key)` path (also how a retired react draws on a fresh device).

```mermaid
sequenceDiagram
    autonumber
    participant S as Sync (react log / getDifference)
    participant C as ReactCatalogue (client)
    participant Q as Download queue (client)
    participant LS as Local DB
    participant R as Core /reacts
    participant PG as Postgres
    participant UI as Picker / bubble

    S-->>C: message reactions with react_key k
    C->>C: need(k)
    alt known at the current rev
        C-->>UI: draw it (still or animation as in B)
    else unknown
        UI->>UI: placeholder
        C->>R: GET /reacts/k
        R->>PG: visible to me? (builtin incl. retired, mine, or used in my chat)
        alt 404, I cannot see it
            R-->>C: 404, remembered until the next sync
        else found
            R-->>C: react (rev, deleted, parts)
            C->>LS: upsert react (deleted stays out of the picker)
            C->>Q: idle at the FRONT, animation parts LOW
            Q-->>UI: still replaces the placeholder (as in A)
        end
    end
```

#### D. Replace and retire

- **Replace** (server: new `asset_version` row, catalogue rev + 1): the next sync (A) brings the
  react at the new rev; its `parts` are replaced and only its parts are queued. A part whose sha256
  did not change is already stored, so only the changed bytes are fetched. A download of the old rev
  that finishes late writes 0 rows.
- **Retire / delete**: the sync brings `deleted = true`; the react leaves the picker, its files and
  `local_path`s stay, old messages keep drawing it. A fresh device gets it through C.

## 6. Testing / done

- Backend: migration test, loader test (real hashes, rev bump on change only), `CanReadMedia` for
  builtin/retired/custom parts, catalogue returns `parts`.
- Client unit: queue priority and `need()` bump, sha256 mismatch rejected, concurrent `json_set`
  on two parts keeps both, rev guard drops a stale download, offline pause/resume.
- Client unit: a bundled part with a matching server sha256 is never fetched; a mismatching one
  is fetched and the bundled file is not drawn.
- Live e2e: clean install, network off → the 6 bar reacts draw and animate, the other 20 show
  placeholders; build contains only the 6 bar keys. Network on, first sync → picker draws stills, tap before the
  animation arrives shows the still, after the queue drains a tap animates; replace a builtin on
  the server → app refetches only that react; retire → hidden in picker, still drawn on an old
  message on a fresh device. KR1 and bench:storm unchanged.

## 7. Left to the builder

- Queue concurrency and backoff numbers (start at 3 parallel, tune with the bench).
- Exact system-user id for builtin media.
- Whether `static_path` / `animation_path` can be dropped in a later migration.
