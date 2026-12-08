# Vendor react packs — design (4 Dec 2026)

Sequence flows: `research_notes/2026-12-04-vendor-react-packs-sequence.md`, also in Notion
"Vendor react packs: sequence flows" (42cc53c1d44c81a28024c6b26f0d0924, under the v2 hub). The
flows are part of this design; where this text and a flow disagree, the flow wins.

Base: branch `vendor-reacts/1-design` from `react-log/9-server-enhance` (PR #260).

## 1. Intent

End users should no longer make their own reacts. Instead a **vendor** account makes them, in
**packs**, with the same richness as our six built-in reacts: an idle still plus the hover, center,
around, effect and activate Lottie animations. Every user sees every published pack. We reuse the
v1/5 custom-react machinery (`reacts` versions, chunked media upload, the client catalogue) rather
than building a second system.

## 2. Goals, non-goals, anti-goals

Goals
- Only `kind = vendor` accounts can create packs and upload reacts; a normal user gets 403.
- A vendor react has 1 to 6 parts: `idle` (required) and optional `hover`, `center`, `around`,
  `effect`, `activate`. Missing animation parts mean the react draws still-only for that moment.
- Vendor can create a pack, add reacts to it, publish it, replace a react (version + 1), and retire
  the pack.
- Every user sees every published pack in the picker and can react with it.
- Vendor test accounts can be created from the CLI, and the demo seeds a few.

Non-goals (this round)
- Per-user unlock / sticker store, payments, pack ordering per user.
- Moving the six built-ins into a server pack (option C, later).
- A live push of catalogue changes (a new pack shows on the next login/reconnect).
- Cache eviction of downloaded animation parts.

Anti-goals (a failure even if it works)
- Sync downloading every animation file of every pack (bandwidth/disk blow-up).
- Old messages losing their react drawing after a replace, retire or user-react removal.
- Any change to the reaction log / pull path (`react_ops`, REACT, REACT_SIGNAL, `/reacts/pull`):
  a vendor react is just another `react_key` there.
- A second upload protocol: parts use the existing `/media` chunk upload unchanged.

## 3. Constraints

- Postgres/Redis changes need the user's approval before they are applied (standing rule). The
  repo now has numbered migrations (`001`–`006`); this adds `007_vendor_reacts.sql`, guarded and
  idempotent like the others. Already-applied migrations are not edited.
- `reacts` is versioned: a change adds a row and retires the old one; rows are never edited.
- Server code must not import client crypto packages; layer rules in `internal/architecture`.
- Protocol v10 frames are unchanged. All new surface is HTTP on the core.
- Desktop and browser clients both use `ReactCatalogue`; both must work.

## 4. Approaches considered

- **A. Vendor uploads in the app (picked 4 Dec).** Account kind + packs table + per-part files;
  vendor uses the app and the existing chunk upload; clients download stills on sync and animation
  parts on demand. Most new code, but real vendor accounts that maintain their own packs.
- **B. Ops loads vendor folders with a CLI.** Least code (extends `chat reacts load`), but vendor
  "accounts" are only names and a vendor cannot update their own packs. Rejected.
- **C. A + built-ins become a system pack.** One code path for all reacts, but it rewrites working
  built-ins and every KR test that depends on them for no gain yet. Deferred.

## 5. Decided design

### 5.1 Server data (migration 007, needs approval)

- `users.kind text NOT NULL DEFAULT 'user' CHECK (kind IN ('user','vendor'))`.
- `react_packs(pack_id uuid PK, vendor_id text FK users, name text, status text
  CHECK (status IN ('draft','published','retired')), created_at, updated_at)`.
- `reacts.pack_id uuid NULL FK react_packs` (NULL = builtin or a legacy user react).
- `react_files(react_id uuid FK reacts, part text CHECK (part IN
  ('idle','hover','center','around','effect','activate')), media_id uuid, sha256 text, bytes int,
  PRIMARY KEY (react_id, part))`. Rows belong to one react version; a replace writes a new set.
- For a vendor react, `reacts.still_media_id` = the idle part's media and `renderer = 'lottie'`
  when any animation part exists, else `png`; this keeps older code that reads `reacts` working.
- Catalogue cursor: pack publish/retire must move `GET /reacts?since_rev=` for every user. They do
  it the same way a react change does today (each catalogue change is a new row whose
  `created_at` is the cursor); the builder picks the exact mechanism (e.g. publish/retire writes a
  new version row for each react in the pack, or the cursor also reads `react_packs.updated_at`).

### 5.2 Server behaviour

- `POST /react-packs {name}` → 201 `{pack_id}`; non-vendor → 403 `not_vendor`.
- `POST /react-packs/{id}/publish`, `POST /react-packs/{id}/retire` → owner vendor only (else 404,
  so the id isn't confirmed). Publishing an empty pack → 422 `empty_pack`.
- `GET /react-packs?mine=1` → the vendor's packs with their reacts (for the vendor's pack screen).
- `POST /reacts/custom` gains `pack_id` and `parts: {part: media_id}`; for a vendor it requires
  `pack_id` owned by the caller, every media complete and owned by the caller, `idle` present.
  Per part: idle is PNG or WebP, animation parts are Lottie JSON; size cap 10 MB per part. Rejects:
  `bad_format`, `too_big`, `missing_idle`, `not_owner` (422). A non-vendor gets 403 `not_vendor`.
  `replaces_key` adds a version (rev + 1) and retires the old one, as today.
- Parts upload through `POST /media` → `GET status` → `PUT chunks` → `complete` with
  `purpose=react`, unchanged (flow 1).
- Visibility: `reactVisibleToUser` gains "react's pack is published or retired" (retired stays
  visible by key so old messages draw; it is only hidden from the picker). `CanReadMedia` also
  allows media referenced by `react_files` of a visible react. Draft packs: vendor only.
- `GET /reacts?since_rev=` and `GET /reacts/{key}` return `pack_id`, pack name/status, and
  `parts: [{part, media_id, sha256, bytes}]`.
- Existing user-owned custom reacts: no longer creatable, still served by key for old messages.
- **Dedupe (call):** a vendor react's `content_sha256` is the sha256 of its sorted
  `part:sha256` lines, so replacing any one part is a new hash and a new version; two reacts that
  share only an idle still don't collide. `PublishedBySHA` dedupe stays, on that hash.
- **The old single-file shape (call):** `POST /reacts/custom` with `media_id` + `still_media_id`
  is removed; vendors always send `parts`. Existing tests and KR harness steps that upload a
  custom react as a normal user are rewritten to use a seeded vendor; their assertions stay.
- **Pack lifecycle (call):** draft → published → retired, and retired → published again is
  allowed. A draft can be retired (it just disappears). Reacts can be added to a published pack;
  each add moves the catalogue cursor. A single react can be removed with the existing
  `DELETE /reacts/{key}` (hidden in the picker, still drawn on old messages). Pack name is unique
  per vendor (409 `name_taken`).
- **Caps:** 10 MB per part; at most **50 reacts per pack** (422 `pack_full`).

### 5.3 Vendor accounts

- `chat user add <login> --vendor [--display <name>] --password-stdin` creates a vendor, and
  `chat user kind <login> vendor|user` switches an existing account.
- `scripts/demo.sh up` seeds two vendors, `vendor_cats` and `vendor_pets`, each with one published
  pack built from the files in `frontend/src/renderer/assets/reactions/` (stand-in art) so the
  picker shows vendor packs out of the box. That folder is gitignored (`pnpm assets:reactions`):
  if it is missing, seeding skips the packs with a warning and still creates the vendor accounts
  (call). Without auth (opt-in), identity is a header and anyone
  can claim to be a vendor; that is accepted for the sandbox and noted in the README.
- **The client learns its own kind (call)** from a new core HTTP `GET /me` →
  `{user_id, display_name, kind}`, called after connect alongside the catalogue sync. No frame
  changes, and it works with auth off. The vendor pack screen shows only for `vendor`; the
  server's 403 is the real guard.

### 5.4 Client

- `ReactCatalogue.sync()` (login, reconnect) stores reacts + packs and downloads **only idle
  stills**, one job per key, `setReactStill(key, rev, path)` guarded by rev (flow 3).
- New `needParts(key, parts[])`: picker hover → `hover`; tap → `activate`; react landing on a
  bubble → `center`, `around`, `effect`. Each part is downloaded once per (key, rev), sha256 and
  Lottie-JSON checked, saved to a local `react_parts(react_key, rev, part, local_path, sha256)`
  table, written only if the rev still matches (flow 3b). Until then the still is drawn.
- The renderer plays vendor parts through the same Lottie renderer path as built-ins, with the
  local file in place of the bundled URL.
- `need(key)` for an unknown key is unchanged except that published-pack reacts always resolve
  (flow 4).
- Picker: built-ins first, then one tab per published pack; retired packs and drafts are hidden.
  "My reacts" tab and the user upload button are removed for `kind = user`.
- Vendor screen: list my packs (draft/published/retired), create a pack, add/replace a react with
  six file slots, publish, retire. Upload uses `react_uploads` one row per part, parts one at a
  time idle first, resumable after restart (flow 1).
- Local schema changes on both desktop SQLite and browser IndexedDB, with a version bump each.

## 6. Testing / done

- Go: unit tests for the pack and custom-react rules (vendor only, idle required, ownership, per
  part format/size, replace rev), postgres tests for visibility and `CanReadMedia`, a migration
  test that 007 is idempotent.
- Client: catalogue tests for stills-only sync, `needParts` once per (key, rev), rev guard on
  replace mid-download, 404 memory.
- Live e2e: vendor uploads a 6-part react, publishes; a second user on another device sees the
  pack after reconnect, hovers (hover part fetched once), reacts; a third user receives and draws
  it; vendor replaces hover → others redraw; vendor retires → hidden in picker, old message still
  draws. Normal user upload → 403. Existing reaction KRs still pass.

## 7. Left to the builder

- Exact file/module layout inside the existing hexagonal packages.
- JSON field names beyond those named here.
- How pack publish/retire moves the catalogue cursor (5.1, either way is fine if one cursor read
  sees it).
- Vendor screen layout (plain, matching the existing upload dialog).
