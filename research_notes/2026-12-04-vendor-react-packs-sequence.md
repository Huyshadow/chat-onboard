# Vendor react packs: sequence flows (proposal, 4 Dec 2026)

**Short version.** Only vendor accounts can upload reacts now. A vendor puts reacts into a pack, and
each react has the same six files as a built-in one: idle still, hover, center, around, effect and
activate. When the vendor publishes a pack, every user sees it in the picker. Clients sync the
catalogue with `GET /reacts?since_rev=` (as they do today), download each react's idle still on
sync, and load the animation parts only when something is about to play them. Everything is cached
per react and version. The still shows until an animation part arrives. A normal user's upload gets 403.

Status: proposal. Approach A was picked on 4 Dec. The database changes below still need approval
before anything is applied.

## Proposed changes (not applied)

- `users.kind` `user | vendor` (default `user`). Vendor accounts are seeded with a CLI command.
- `react_packs(pack_id, vendor_id, name, status draft|published|retired, rev, created_at)`.
- `reacts.pack_id` (NULL = builtin). `owner_id` stays as the vendor.
- `react_files(react_id, part, media_id, sha256, bytes)` with
  `part IN ('idle','hover','center','around','effect','activate')`. `idle` is required; the
  animation parts are optional, so a vendor can ship a still-only react.
- Client (local): `reacts` gains `pack_id`; a `react_parts(react_key, rev, part, local_path, sha256)`
  cache; `react_uploads` gets one row per part on the vendor's machine.

## 1. Vendor uploads a react into a pack

Each part goes through our existing resumable chunk upload as it is today (`frontend/src/chat/adapters/media/uploader.ts` `uploadFile`, server `backend/internal/core/application/media/upload.go` `UploadService`). Nothing new in the chunk protocol; only `purpose=react` (10 MB cap per part) and the parts list on `POST /reacts/custom` are new.

- **Chunk size 512 KiB**, set by the server in the `POST /media` answer. A Lottie part is usually one chunk; a 10 MB part is 20.
- **Init is content-addressed**: `media` is `UNIQUE (owner, sha256)`, so posting the same file again returns the same `media_id`. A restart re-runs Init and resumes; an unchanged part on replace costs nothing.
- **Status bitmap** (`GET /media/{id}/status`): one bit per chunk; the client sends only the missing ones.
- **PUT chunk**: 3 in flight, each with its own sha256; the server streams to disk while hashing, fsyncs, then marks `media_chunks`. Sending a chunk twice is harmless. A failed chunk retries alone with backoff (5 tries); 400/404/413 are not retried.
- **Complete**: the server assembles into a new file and checks the whole-file sha256. 409 (a chunk file was lost, its bit cleared) or 422 (whole hash wrong, every chunk forgotten) → the client goes back to Status, up to 3 rounds.
- **Parts one after another**, idle first, so at most 3 chunks are in flight for the whole react (proposal).

```mermaid
sequenceDiagram
    autonumber
    actor V as Vendor
    participant VC as Vendor client
    participant LS as Vendor local DB
    participant M as Core /media
    participant FS as Blob store (disk)
    participant R as Core /reacts
    participant PG as Postgres

    V->>VC: New pack "Cats"
    VC->>R: POST /react-packs (name)
    R->>PG: check users.kind = vendor
    alt not a vendor
        R-->>VC: 403 not_vendor
    else vendor
        R->>PG: INSERT react_packs status=draft
        R-->>VC: pack_id
    end

    V->>VC: Add react "cat_love" with 6 files
    VC->>VC: per part: sha256 + format sniff (webp/png for idle, Lottie JSON for the rest), size at most 10 MB
    VC->>LS: react_uploads, one row per part (file_path, sha256), status=uploading

    loop each part, idle first, one part at a time
        VC->>M: POST /media (size, sha256, mime, name, purpose=react)
        M->>PG: size cap 10 MB, then INSERT media or reuse the row with the same (owner, sha256)
        M-->>VC: media_id, chunk_size 512 KiB
        VC->>LS: save media_id on the part row
        loop round, at most 3
            VC->>M: GET /media/{id}/status
            M->>PG: SELECT media_chunks
            M-->>VC: bitmap, one bit per chunk
            par up to 3 chunks in flight
                VC->>M: PUT /media/{id}/chunks/{n} (bytes, chunk sha256)
                M->>FS: stream + hash, length and hash check, fsync, rename
                M->>PG: mark chunk n stored
                M-->>VC: 204, or retry this chunk alone with backoff
            end
            VC->>M: POST /media/{id}/complete
            M->>FS: assemble into a new file, check whole-file sha256
            alt all good
                M->>PG: media complete (+ media job row)
                M-->>VC: 200 media_id
            else 409 a chunk file is lost
                M->>PG: forget that chunk
                M-->>VC: 409, next round sends it again
            else 422 whole hash wrong
                M->>PG: forget every chunk
                M-->>VC: 422, next round sends them all
            end
        end
    end

    VC->>LS: status=processing
    VC->>R: POST /reacts/custom (pack_id, name, parts: part to media_id, replaces_key?)
    R->>PG: kind = vendor, pack owned by caller, every media complete and owned by caller
    R->>R: per part: format check, size cap, idle required
    alt rejected (bad_format, too_big, missing_idle, not_owner)
        R-->>VC: 422 reason
        VC->>LS: status=rejected, error=reason
    else ready
        R->>PG: 1 tx: INSERT reacts (pack_id, owner_id, asset_version) + react_files rows
        R-->>VC: 200 react (react_key, rev, parts)
        VC->>LS: 1 tx: upsert reacts, delete react_uploads rows
    end
```

**After a crash or app restart:** the vendor client reads `react_uploads` rows still in `uploading`, re-runs `POST /media` for each part (same sha256 gives the same `media_id`), and the Status bitmap says which chunks are left. Parts already complete skip straight to `POST /reacts/custom`.

## 2. Vendor publishes, replaces or retires

```mermaid
sequenceDiagram
    autonumber
    actor V as Vendor
    participant VC as Vendor client
    participant R as Core /reacts
    participant PG as Postgres

    V->>VC: Publish pack
    VC->>R: POST /react-packs/{id}/publish
    R->>PG: 1 tx: pack status=published, catalogue rev + 1
    R-->>VC: 200

    V->>VC: Replace hover.json of cat_love
    Note over VC,R: same as flow 1 with replaces_key=cat_love
    R->>PG: 1 tx: new reacts row asset_version + 1, new react_files, old version retired
    Note over PG: old messages keep the key, every client redraws with the new version

    V->>VC: Retire pack
    VC->>R: POST /react-packs/{id}/retire
    R->>PG: pack status=retired, catalogue rev + 1
    Note over PG: hidden in the picker, still served by key for old messages
```

## 3. Any user: catalogue sync (stills only)

Built on the client's existing `ReactCatalogue` (`frontend/src/chat/application/react-catalogue.ts`): `sync()` on login and reconnect, one job per react key at a time, and `setReactStill(key, rev, path)` only writes when the rev still matches, so a replace that lands mid-download drops the old file. The UI never reads the DB itself; it listens to `onReady`.

What changes from the first draft:
- **Sync downloads only the idle still**, never the five animation parts. A pack of 40 reacts is 40 small images, not 240 files.
- **No timer.** Sync runs on login and reconnect as today; a pack published while I'm online shows up on the next reconnect (a push for catalogue changes is a later option).
- **Server visibility:** today a custom react is visible only if it was used in one of my chats (`reactVisibleToUser`). A react in a **published** pack becomes visible to every user, and `CanReadMedia` lets every user read its `react_files` media. A draft pack stays visible to its vendor only.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Picker / bubble
    participant C as ReactCatalogue (client)
    participant LS as Local DB
    participant R as Core /reacts
    participant M as Core /media
    participant PG as Postgres

    Note over C: login or reconnect
    C->>LS: load(): stored reacts + cursor
    C-->>UI: onReady(rows), draw what is stored
    C->>R: GET /reacts?since_rev=&keys=
    R->>PG: builtins + published packs + mine, changed after since_rev
    R-->>C: page (react_key, rev, pack, parts with media_id + sha256), new rev
    C->>LS: 1 tx: upsert reacts + packs, cursor = new rev (still cleared when rev moved)
    C-->>UI: onReady(rows), new reacts show as placeholders
    par each react with no still at this rev, one job per key
        C->>M: GET /media/{idle media_id}
        M->>PG: CanReadMedia: owner, or used in my chat, or in a published pack
        M-->>C: 200 bytes, ETag = sha256, immutable
        C->>C: check sha256 and image format
        C->>LS: setReactStill(key, rev, path), skipped if rev moved meanwhile
        C-->>UI: onReady(rows), the still replaces the placeholder
    end
    Note over C,M: a failed still stays a placeholder and is tried again on the next sync
```

## 3b. Animation parts load when they are needed

The animation parts load only when something is about to play them. Picker hover needs `hover`; a tap needs `activate`; a react landing on a bubble needs `center`, `around` and `effect`. A part is cached per (key, rev) and never fetched twice.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Picker / bubble
    participant C as ReactCatalogue (client)
    participant LS as Local DB
    participant M as Core /media

    UI->>C: needParts(key, [hover])
    C->>LS: react_parts for (key, rev, hover)
    alt cached
        C-->>UI: local path, play the Lottie
    else not cached
        UI->>UI: keep the still, no animation yet
        C->>M: GET /media/{hover media_id}
        M-->>C: 200 bytes (Range and ETag supported)
        C->>C: check sha256 and Lottie JSON
        C->>LS: react_parts (key, rev, hover, local_path), skipped if rev moved
        C-->>UI: ready, play from the next hover
    end
    Note over UI,C: a failed part means the still only, tried again the next time it is needed
```

## 4. A message carries a react this device has never seen

This is the existing `catalogue.need(key)` path. The only change: a react in a published pack is always visible, so the lookup no longer depends on whether the react was used in one of my chats.

```mermaid
sequenceDiagram
    autonumber
    participant S as Sync (pull / getDifference)
    participant C as ReactCatalogue (client)
    participant LS as Local DB
    participant R as Core /reacts
    participant M as Core /media
    participant UI as Picker / bubble

    S-->>C: message reactions with react_key cat_love
    C->>C: need(cat_love)
    alt known at the current rev with a still
        C-->>UI: draw it
    else unknown, or still missing
        UI->>UI: placeholder
        C->>R: GET /reacts/cat_love
        alt 404, I cannot see it
            R-->>C: 404, remembered until the next sync
        else found (also for a retired pack)
            R-->>C: react (rev, parts)
            C->>LS: upsert reacts
            C->>M: GET /media/{idle media_id}
            C->>LS: setReactStill(key, rev, path)
            C-->>UI: onReady(rows), the still replaces the placeholder
        end
    end
    Note over C,UI: animation parts then load as in 3b
```

## 5. A normal user tries to upload

```mermaid
sequenceDiagram
    participant U as User client
    participant R as Core /reacts
    U->>R: POST /reacts/custom
    R-->>U: 403 not_vendor
    Note over U: the upload button is hidden for kind=user, the 403 is the real guard
```

## Open for the design doc

- Existing user-owned custom reacts: keep serving them by key for old messages, hide "My reacts".
- Size cap per part (10 MB today per react) and per pack.
- Built-in six stay bundled; moving them into a "system" pack is a later option (C).
