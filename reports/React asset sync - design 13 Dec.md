# React asset sync: design (13 Dec 2026)

PR #321 (worktree `chat-onboard-wt/react-asset-sync`). Full spec: `docs/superpowers/specs/2026-12-11-react-asset-sync-design.md` §8. Plan: `docs/superpowers/plans/2026-12-11-react-asset-sync.md` Part 2.

**In short:** the 6 bar reacts are always in the build. The other 20 builtins (and custom reacts later) are downloaded one part at a time, only when the page needs that part. Downloaded builtin files get CDN-style addresses by sha256. Our own core serves them for now, and a CDN can sit in front later with no code change.

## Contents

1. [What ships, what downloads](#1-what-ships-what-downloads)
2. [Where a part comes from](#2-where-a-part-comes-from)
3. [Sign-in and catalogue sync](#3-sign-in-and-catalogue-sync)
4. [Desktop: a part is needed](#4-desktop-a-part-is-needed)
5. [Web: a part is needed](#5-web-a-part-is-needed)
6. [When a download fails](#6-when-a-download-fails)
7. [Replace, then cleanup at startup](#7-replace-then-cleanup-at-startup)
8. [Web vs desktop](#8-web-vs-desktop)
9. [1M devices](#9-1m-devices)
10. [Status and next steps](#10-status-and-next-steps)
11. [Edge cases](#11-edge-cases)
12. [For the reviewer](#12-for-the-reviewer)

## 1. What ships, what downloads

| Reacts | How the device gets them | Offline on first launch |
|---|---|---|
| 6 bar reacts: `like`, `heart`, `haha`, `wow`, `sad`, `angry` | **In the build** (`BAR_KEYS`, 6.4 MB, `bundled.json` with each part's sha256) | ✅ Yes |
| Other 20 builtins | **Downloaded on demand**, one part at a time | Placeholder until the still arrives |
| Custom reacts (later) | Same download path, from `/media` | Placeholder |
| A bar react the server changed | Its sha256 no longer matches `bundled.json`, so that part downloads like the others | Bundled file is used until the first sync |

- Sign-in downloads **0 part bytes** (the old plan downloaded every still at sign-in and every clip in the background, about **23.8 MB**).
- A tap never waits on the network. A missing clip plays a generic burst drawn from the still.

Which part is wanted when:

| On the page | Part |
|---|---|
| A pill or picker icon with no still | `idle` |
| Hover in the picker | `hover` |
| A tap | `activate` + `effect` |
| A react landing on a bubble | `center` + `around` |

## 2. Where a part comes from

| React | URL | Auth | Server work |
|---|---|---|---|
| Builtin | `<assetRoot>/reacts/<sha256>` | None, no credentials | Static file read, no DB |
| Custom | `GET /media/{media_id}` (unchanged) | Bearer + `CanReadMedia` | DB check + blob read |

- `assetRoot` is client config. Now: the core's own origin + `/assets`. Later: the CDN host.
- `/assets/reacts/<sha256>` headers: `Cache-Control: public, max-age=31536000, immutable`, `ETag: "<sha256>"`, `Access-Control-Allow-Origin: *`. A name that is not 64 hex characters is a 404.
- The loader writes each builtin part to `CHAT_ASSET_DIR/reacts/<sha256>`. A builtin part has no `media_id` and no media row. No new migration (`parts` is JSON).
- Custom parts only: `/media` answers **503 + `Retry-After`** over an in-flight cap and **429 + `Retry-After`** when a caller's bucket is empty (in memory, no Redis). Attachments are never limited.

## 3. Sign-in and catalogue sync

Rows only, no files.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Page (pill / picker)
    participant C as Catalogue (client)
    participant LS as Local DB
    participant R as Core GET /reacts
    participant PG as Postgres
    Note over C: startup: cleanup runs first (section 7)
    C->>LS: load stored rows + cursor
    C-->>UI: onReady(rows), draw what is on the device
    C->>R: GET /reacts?since_rev=
    R->>PG: builtins + mine, changed after since_rev
    R-->>C: rows with parts {sha256, bytes} (custom also media_id)
    C->>LS: upsert rows, a new rev clears local paths
    C->>C: bar part with the same sha256 as bundled.json = downloaded
    C-->>UI: onReady(rows)
    Note over C,UI: no part download here, 0 bytes at sign-in
```

## 4. Desktop: a part is needed

The chat process downloads. The page only sees `media://r/<sha256>`, so there is no CSP or CORS change.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Renderer (pill / ReactionLottie)
    participant AW as Animation worker (ThorVG)
    participant CP as Chat process (catalogue + queue)
    participant DB as SQLite reacts.parts
    participant FS as userData/reacts/sha256
    participant MP as Main: media:// protocol
    participant S as Core /assets or /media
    UI->>UI: part missing: still or burst now
    UI->>CP: IPC wantReactPart(key, part), fire and forget
    alt cooling down or blocked for this rev
        CP-->>UI: nothing (fallback keeps playing)
    else
        CP->>FS: has(sha256)?
        CP->>S: GET part (builtin no auth, custom Bearer)
        S-->>CP: bytes
        CP->>CP: check size, sha256, format
        CP->>FS: write sha256.tmp, rename
        CP->>DB: json_set local_path = r/sha256 WHERE key AND rev
        CP-->>UI: catalogue change (IPC), onReady(rows)
        UI->>MP: img src = media://r/sha256 (still)
        MP->>FS: read file
        UI->>AW: play clip
        AW->>CP: IPC reactPartText(r/sha256)
        CP-->>AW: Lottie JSON as data
    end
```

## 5. Web: a part is needed

The chat Worker of the tab that holds the lock downloads. Cache Storage `chat-react-parts` holds the bytes.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Page (tab holding the lock)
    participant AW as Animation worker (ThorVG)
    participant W as Chat Worker (catalogue + queue)
    participant IDB as IndexedDB reacts.parts
    participant CS as Cache Storage chat-react-parts
    participant S as Core /assets or /media
    Note over UI,W: one Worker per user holds navigator.locks, other tabs show "use here"
    UI->>UI: part missing: still or burst now
    UI->>W: postMessage wantReactPart(key, part)
    alt cooling down or blocked for this rev
        W-->>UI: nothing (fallback keeps playing)
    else
        W->>CS: match /react-parts/sha256?
        W->>S: fetch part (builtin: credentials omit, no headers)
        S-->>W: bytes
        W->>W: check size, sha256, format
        W->>CS: put /react-parts/sha256
        W->>IDB: tx: get row, rev still the same, set local_path
        W-->>UI: catalogue change
        UI->>CS: match sha256, blob
        UI->>UI: URL.createObjectURL(blob), img src = blob:
        UI->>AW: play clip (local path)
        AW->>CS: open the same cache, read JSON itself
    end
```

## 6. When a download fails

There is one queue lane per origin (`/assets`, `/media`). Each lane pauses on its own.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Page
    participant Q as Queue lane
    participant S as Server (/assets or /media)
    Q->>S: GET part
    alt 429 / 503 + Retry-After
        S-->>Q: wait N s
        Q->>Q: pause this lane N s + 0-20% jitter, no try used
        Note over Q: the other lane keeps going
    else network error / 5xx / 408
        S-->>Q: error
        Q->>Q: try n of 5, wait random(0, min(60 s, 2^(n-1) s))
        opt 5th failure
            Q->>Q: stop, cooldown 5 min +-20%
            UI->>Q: want() during the cooldown is ignored
        end
    else other 4xx, or the bytes fail the check
        S-->>Q: 404 / bad sha256 / bad format
        Q->>Q: stop, blocked until the rev changes or a restart
    end
    UI->>UI: still or burst plays the whole time
```

| Failure | Scope | Can ask again |
|---|---|---|
| 429 / 503 + `Retry-After` | 🟡 Whole lane | After the pause, no try used |
| Network, 5xx, 408 | 🟢 One part | 5 tries, then a **5 min** cooldown |
| Other 4xx, failed check | 🔴 One part | New rev, or a restart |
| Offline | Whole queue | When back online, no try used |

- The page calls `want` on every missing draw. **`want` during a cooldown or block does nothing**, so a broken part is not asked for on every render.
- The try counter resets only on success, on a rev change, or when the cooldown ends. A new `want` never resets it.
- Cooldowns and blocks live in memory and reset on restart: at most 5 more tries per part per device.

## 7. Replace, then cleanup at startup

```mermaid
sequenceDiagram
    autonumber
    participant Op as Operator (loader)
    participant A as Asset dir / CDN origin
    participant PG as Postgres
    participant C as Catalogue (client)
    participant F as Part files
    participant UI as Page
    Op->>A: write the new file reacts/new-sha (the old file stays)
    Op->>PG: new asset_version row, catalogue rev + 1
    C->>PG: next sync (section 3) brings rev + 1
    C->>C: local path cleared, an old download finishing late writes 0 rows
    UI->>C: want(key, part) when drawn: fetch new-sha
    Note over F: the old-sha file now has no row pointing at it
    Note over C,F: next app start, before the queue and before any URL reaches the page
    C->>F: list saved sha256s
    C->>F: delete those no stored row points to
    Note over F: retired reacts keep their row, so their files stay. Bundled files are never touched.
```

- Why at startup: right after a sync, the page or the animation worker may still be reading the old file through a path it just got. At startup nothing holds a path yet, so there is no race and no reference counting.
- Cost: one old file per replace waits until the next restart.
- Later: a size cap for custom reacts, least recently played first.

## 8. Web vs desktop

| Topic | Desktop | Web | Status |
|---|---|---|---|
| Who downloads | Chat process | Chat Worker of the lock-holding tab | 🟢 Same rules |
| Storage | Files by sha256, never evicted | Cache Storage, **the browser can evict it** | 🔴 Gap A |
| Fetching from a CDN host later | No CSP/CORS involved | `connect-src` must list the CDN host; the CDN sends `Access-Control-Allow-Origin: *` | 🟡 Later, with the CDN |
| "Startup" for cleanup | Chat process start: nothing holds a path | Worker start, **but the Worker also restarts while the page lives** (respawn, "use here") | 🔴 Gap B |
| Clip read by the animation worker | IPC to the chat process | Opens Cache Storage itself | 🟢 Done (`31215a11`) |
| No secure context | n/a | No Cache Storage: nothing downloads, parts stay on the still / placeholder | 🟢 Accepted |

**Gap A: an evicted part is never fetched again.** After the browser evicts Cache Storage, the IndexedDB row still has `local_path`. `want` returns early because the part looks downloaded, and the page's blob read returns nothing, so the pill stays on the still for good. Proposed fix: when the cache read fails, the page calls `want` with a `missingFile` flag; the Worker clears that `local_path` (rev-guarded) and queues the part.

**Gap B: cleanup on a Worker respawn.** A respawned Worker would run cleanup while the page and its animation worker may still use an old sha256 after a replace. Proposed fix: on web, run cleanup only on the first Worker start after a page load, never on a respawn or "use here".

## 9. 1M devices

Only the 20 downloaded builtins (and custom reacts) count here; the 6 bar reacts never hit the server.

| Event | #321 as first built (builtins via `/media`) | This design (builtins via `/assets`, CDN later) |
|---|---|---|
| Normal use | **~30M** requests, each with auth + a DB query | Now: ~30M static reads, no DB. With a CDN: about hundreds reach our server |
| A popular builtin replaced | **~1–3M** in minutes, each a DB query | Now: same count, static reads. With a CDN: edge hits |
| Reconnect storm | 1M × `GET /reacts` (DB) | 🔴 Unchanged: 1M × `GET /reacts` |
| A broken file | Retried forever | 1 request per device, then blocked |

Open points:
- Without a CDN or caching proxy in front, `/assets` still takes every request. The requests are cheap, but for a real rollout the CDN is needed.
- `GET /reacts` per user on every reconnect is not solved. Later fix: the builtin list as one versioned file on the asset root, with only its version number in the login reply.
- The `/media` limit only covers custom parts. It could wait until custom reacts have real traffic.

## 10. Status and next steps

| Task | Status |
|---|---|
| 11. Download on demand + fallback burst | 🟢 Code done, uncommitted; full unit suite **3290/3290** passes |
| 12. `/assets/reacts/<sha>` route + loader writes the asset dir | ⚪ Not started |
| 13. Client downloads builtins from `assetRoot`, one lane per origin | ⚪ Not started |
| 14. Retry rules (section 6) | ⚪ Not started |
| 15. `/media` limit for custom parts | 🟡 `IsReactPart` check + test written, uncommitted |
| 16. Startup cleanup (section 7), with the web fixes A and B | ⚪ Not started |
| 17. Live e2e update | ⚪ Not started |

## 11. Edge cases

Legend: ✅ handled (code or spec says so) · 🔴 gap, needs a fix · 🟡 needs a decision.

### 11.1 Catalogue and versions

| # | Case | Expected | Status |
|---|---|---|---|
| C1 | A replace lands while the old rev's part is still downloading | The late download writes 0 rows (`WHERE key AND rev`); the new rev's part is wanted on the next draw | ✅ |
| C2 | A replace changes only one part (e.g. `center`) | The other parts keep their sha256, `files.has` is true, no GET | ✅ |
| C3 | Two reacts (or two revs) have identical bytes | One file by sha256; cleanup keeps it while any row points to it | ✅ |
| C4 | The server replaces a bar react | sha256 ≠ `bundled.json`, so that part downloads; the bundled file is not drawn after the first sync | ✅ |
| C5 | The server later sets a bar react back to the bundled bytes | sha256 matches again, it counts as bundled; the downloaded file becomes an orphan, removed at the next startup | ✅ |
| C6 | A react is retired or deleted | Hidden in the picker, still drawn on old messages; its row and files stay | ✅ |
| C7 | A message carries a key this device has never seen | `byKey` lookup, then stored; a 404 is remembered until the next sync | ✅ |
| C8 | **`byKey` fails with a network error or 5xx** | Today: logged, not remembered, so the next `want` on the next render calls `GET /reacts/{key}` again. With many pills on screen this hits the server on every render. Fix: the same cooldown rule as parts (5 tries, then 5 min) for lookups | 🔴 |
| C9 | The catalogue sync fails (offline, 5xx) | Stored rows draw; parts of stored rows still download; sync retries on the next reconnect | ✅ |
| C10 | A published react has no `idle` part (bad server data) | Placeholder; no burst (the burst needs the still) | ✅ |
| C11 | A part's `bytes` in the catalogue is over 10 MB | Refused before the GET, blocked for this rev | ✅ |
| C12 | The catalogue's sha256 is wrong (server bug) | Every device downloads once, the check fails, blocked until the rev changes. 1 request per device | ✅ |

### 11.2 Download queue

| # | Case | Expected | Status |
|---|---|---|---|
| Q1 | The same part is wanted 100 times (every render) | One job per (key, rev, part) | ✅ |
| Q2 | A wanted part is in a cooldown or blocked | `want` does nothing, the fallback plays | 🔴 not built yet (Task 14) |
| Q3 | Fast scroll past 50 messages | Every pill on the way wants its still; jobs for pills already off screen still download. 🟡 Accept (stills are 1–5 KB), or drop a job not wanted again within N s | 🟡 |
| Q4 | Picker opens for the first time | Up to 20 `idle` + 20 `hover` wanted at once (~3.4 MB of hover clips). 🟡 Want `hover` only on real hover, not on open | 🟡 |
| Q5 | Receive storm with clips missing | Many `activate`/`effect` wants at once; download and sha256 run in the chat process (desktop) / chat Worker (web), never on the page's main thread; taps play the burst | ✅ (check `bench:storm` unchanged) |
| Q6 | The connection drops mid-download | The job goes back in line, no try used, the queue pauses until online | ✅ |
| Q7 | `navigator.onLine` is true but every request fails (captive portal, bad Wi-Fi) | Counts as transient: 5 tries, then cooldown | ✅ by the rules |
| Q8 | `Retry-After` is huge (e.g. 3600) | 🟡 Cap it (proposal: 10 min) so one bad header does not stop downloads for an hour | 🟡 |
| Q9 | `Retry-After` is an HTTP date, not seconds | Parse both forms (RFC 9110) | 🔴 not built yet |
| Q10 | 429 or 503 without `Retry-After` | Treat as transient (backoff), not as a lane pause | ✅ by the rules |
| Q11 | Both lanes are paused and the user taps | Burst from the still, no wait | ✅ |
| Q12 | A cooldown ends while the part is off screen | Nothing happens until the next `want` | ✅ |
| Q13 | Disk full (desktop `ENOSPC`) or quota exceeded (web `QuotaExceededError`) on save | 🟡 Proposal: block for this session (retrying will not help), log a warn once; the fallback plays | 🟡 |
| Q14 | Sign-out during a download | The queue stops and the request aborts; the temp file is removed | ✅ |

### 11.3 Files on the device

| # | Case | Expected | Status |
|---|---|---|---|
| F1 | The app is killed mid-write | Desktop writes `<sha>.<uuid>.tmp` then renames, so no half file is ever under the real name; temps are removed at startup | ✅ |
| F2 | **Web: the browser evicts Cache Storage** | Gap A: IndexedDB still has `local_path`, `want` returns early, the pill stays on the still for good. Fix: the page reports a failed read, the Worker clears that `local_path` (rev-guarded) and queues the part | 🔴 |
| F3 | **Desktop: someone deletes files in `userData/reacts`** | Same as F2: `media://r/<sha>` 404s and nothing re-fetches. The same fix covers it (the `img` error / IPC read error reports a missing file) | 🔴 |
| F4 | A file is in the store but the row has no `local_path` (crash between save and DB write, or a tab switch) | The next `want` finds it with `files.has`, sets the path, no GET | ✅ |
| F5 | **Cleanup runs with empty or unreadable rows** (DB load failed, or the SQLite v15 rebuild wiped the table) | 🔴 Guard: skip cleanup when `load()` failed. When rows are truly empty after a rebuild, deleting everything is correct (sync restores rows, parts download again on demand) | 🔴 |
| F6 | **Web: the chat Worker restarts while the page lives** | Gap B: cleanup must run only on the first Worker start after a page load | 🔴 |
| F7 | Web: the page holds an object URL and the cache entry is deleted | An object URL is a copy of the blob; the drawn image keeps working | ✅ |
| F8 | Web: object URLs are never revoked | Bounded today (≤ 120 builtin parts). Custom reacts later make it unbounded. 🟡 Revoke on cleanup or keep an LRU | 🟡 |
| F9 | Two accounts on one device | Files are shared by sha256 (content only, reachable only through a row). Cleanup for account B deletes account A's custom files; A downloads them again. 🟡 Accept, or keep one store per account | 🟡 |
| F10 | Web in a non-secure context (plain http, not localhost) | No Cache Storage: nothing downloads, parts stay on the still / placeholder | ✅ |
| F11 | Web: private window with a small quota | Like Q13 | 🟡 |

### 11.4 Tabs, processes, accounts

| # | Case | Expected | Status |
|---|---|---|---|
| T1 | Two tabs open | Only the lock-holding tab's Worker downloads; the other tab shows "use here" | ✅ |
| T2 | "Use here" moves the lock mid-download | The old Worker stops; a file it saved without writing the row is picked up by F4 | ✅ |
| T3 | Desktop second instance | Single-instance lock, one chat process | ✅ |
| T4 | Sign out, sign in as another user | The queue and cooldowns are per session; the new user's catalogue decides which files are needed | ✅ |

### 11.5 Server

| # | Case | Expected | Status |
|---|---|---|---|
| S1 | The loader crashes between writing files and the DB transaction | Files first, then one DB transaction: at worst orphan files on the server, never a row pointing at a missing file | ✅ (order must stay) |
| S2 | **Several cores behind the load balancer, each with its own `CHAT_ASSET_DIR`** | A core without the file answers 404, and the device then blocks that part until the rev changes. 🔴 The asset dir must be shared (one volume), or the loader writes to every core before the DB transaction | 🔴 |
| S3 | `/assets/reacts/<name>` with a bad name or `..` | 404, never reads outside the dir | ✅ by spec |
| S4 | `If-None-Match` from a browser cache | 304 by ETag; the client stores by sha256 anyway, so it rarely asks twice | ✅ |
| S5 | **A CDN caches wrong bytes for a sha256** (poisoned or corrupted edge, `immutable` for a year) | Every device fails the check and blocks that part until a rev bump. 🟡 Proposal: on a sha256 mismatch from the CDN, try the origin once before blocking | 🟡 (later, with the CDN) |
| S6 | Old app builds (before #321) | They draw builtins from their own bundle of 26 and do not read builtin `static_path`. 🟡 Check that a builtin row with no `media_id` (so no `media/<id>` path) does not break their parser | 🟡 |
| S7 | Builtin media rows already written by Task 2 (migration 008 on dev) | Unused after the switch to `/assets`; leave them, remove later | ✅ |
| S8 | A client build that still fetches builtins through `/media` | 403 once `CanReadMedia`'s builtin branch is removed, then blocked for that rev. Dev only | ✅ |
| S9 | Reconnect storm: 1M × `GET /reacts` | Not solved by this design. Later: the builtin list as one versioned file on the asset root | 🔴 later |
| S10 | A new builtin everyone sees right away | Everyone wants its parts at once; without a CDN, `/assets` takes all of it | 🟡 needs the CDN before a real rollout |

### 11.6 Page and animation

| # | Case | Expected | Status |
|---|---|---|---|
| P1 | A tap arrives, the clip is missing, the still is present | The burst plays from the still | ✅ |
| P2 | A tap arrives, the still is missing too | Placeholder, nothing plays | ✅ |
| P3 | The still is present, the hover clip is not | Hover shows the still | ✅ |
| P4 | First launch offline | 6 bar reacts draw and animate from the build; the other 20 show placeholders; nothing throws | ✅ |
| P5 | A clip arrives while its tap animation is already showing the burst | The burst finishes; the next tap plays the real clip (no swap mid-play) | ✅ by spec |
| P6 | The page reads a clip's JSON on every play | Web keeps the last 24 texts by sha256; desktop reads over IPC each time. 🟡 Desktop could cache the same way | 🟡 |

## 12. For the reviewer

- **Code:** worktree `chat-onboard-wt/react-asset-sync`. Client: `frontend/src/chat/application/reactions/` (`react-catalogue.ts`, `part-queue.ts`, `part-check.ts`), `frontend/src/renderer/features/chat/adapters/` (`part-source.ts`, `web/web-part-source.ts`, `desktop/desktop-part-source.ts`), `frontend/src/chat/browser-runtime.ts`. Server: `backend/internal/core/adapters/postgres/media.go`, `catalogue.go`, `cmd/chat/reacts.go`.
- **Fixed decisions, do not reopen:** 6 bar reacts always in the build; the other builtins download on demand; download one part per trigger, not whole reacts.
- **Please check most:** the 🔴 rows (C8, Q2, Q9, F2, F3, F5, F6, S2), whether the retry rules in section 6 can still cause a request storm at 1M devices, and anything missing from section 11.
