# Reaction files on web: Cache Storage, read by the animation worker (12 Dec 2026)

Notion: https://app.notion.com/p/434c53c1d44c81cd96a5eef3dd4cef3a (v2 hub, section 1). Branch `design/react-asset-sync`, not committed.

## Short version

Web keeps downloaded reaction parts in Cache Storage `chat-react-parts` (key `/react-parts/<sha256>`) instead of an IndexedDB
store. The chat Worker writes them; the animation worker reads a clip's JSON itself (`src = r/<sha256>`, player `readPart`), so
the page's main thread reads no file and copies no JSON per play. Desktop unchanged (IPC + JSON with the play).

## Decisions

- Cache Storage over IndexedDB: request/response storage, no version/upgrade/transaction code; same quota and eviction.
- Mime guessed after part-check: the server sends JSON as `application/octet-stream` on purpose (XSS guard).
- Animation worker reads Cache Storage: same origin and secure context; `caches.match()` is not a fetch, so CSP does not block it.
- No Cache Storage (not a secure context): no part store, pills draw the placeholder.
- Old IndexedDB `chat-react-parts` deleted at chat Worker start.

## Measurements (web, headless, reaction storm, "after", 2 runs)

| Version | page fps min / avg | long tasks | worker ms/s |
|---|---|---|---|
| IndexedDB baseline | 59 / 59.9 | 0 | 797 |
| Cache Storage, page reads JSON every play | 0–13 / 45 | up to 3 | 710 |
| + page memo of 24 JSON texts | 60 / 60 | 0 | 829 |
| + animation worker reads the clip (final, 3 runs) | 60 / 60 | 0 | 875 |

Cause of the regression: the read side ran on the page's main thread — `cache.match → blob() → text()` of up to ~1 MB JSON on
every play, then the whole string posted to the worker. KR1–KR4 pass; KR5 and the message storm passed on re-run (both before
the read-side fixes). Unit: 227 files / 3263 tests pass.

## Open items

- Drop or label (bench-only) the page memo in `web-part-source.ts`.
- Log once when Cache Storage is missing.
- Add the worker-reads step to plan Task 6 and the spec.
- Re-run the full KR set, then commit.
