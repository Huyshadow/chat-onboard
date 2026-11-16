# Reaction Chat KR1 — client-side test harness, browser session and shared DAL

Date: 2026-11-05 · Status: draft for review (nothing implemented) · Path: architectural, piece 1 of 3

## 1. Intent

Produce **repeatable, automated evidence for KR1** (probation project "ZaloPC-like chat with smooth reactions and reliable multi-device sync (PC/Web)", acceptance >= 7/10) on the **client side first**. Tests are written against the Notion spec, not against the current repo, so they keep working while the web client is refactored.

Sources of truth: Notion "Reaction Chat — Database Design & ERD (Final MVP v1.1)", its child "Simple Sequence Diagrams", and "6-Week MVP Requirements v1.1". KR1 text in the request is the acceptance list.

### Said by the user

- Client side first; the three simple sequence diagrams and the failure table are the checklist.
- Animation is deferred ("deep focus later"); everything else should be measured by e2e and stress tests.
- The web client will be refactored again by the user.
- The browser must keep the session: identity **and** local data (messages, frames, outbox, cursor).
- Browser storage becomes a **DAL adapter**: a second implementation of the same persistence port, separate from the SQLite one (see 6). Earlier wording was "extend `cache-db.ts`"; that changed after reading the layered architecture (6, decision D1).
- Keep plain `Number` sequence keys (documented deviation, see 6).

### Assumed (please correct)

- KR1 thresholds are exactly as written; "FPS >= 50" uses the MVP NFR wording: >= 50 estimated FPS in >= 95% of eligible 1 s foreground windows.
- "Noise scenario" is not defined anywhere yet; it is a placeholder in this piece (see 9).
- The real Go backend is out of scope; a spec-faithful fake server stands in.

## 2. Decomposition

| Piece | Content | Owner |
|---|---|---|
| 1. Contract + harness (this spec) | `ReactionHarnessClient` contract, spec-faithful fake server, reference client, mutants, Vitest sim, Playwright suite, KR1 report | Claude |
| 2. DAL + browser session | IndexedDB adapter for `ChatPersistence`, contract additions (event cursor, frame fields, outbox `kind`), next SQLite schema version, one conformance suite, `session` store | Claude, separate spec |
| 3. Web refactor | Engine in a browser worker, `window.__reactionHarness`, coalescing, UI | User |
| 4. Retire renderer `cache-db` | Remove the IndexedDB UI cache once its three jobs have a replacement (see 6) | Later, after 2 and the renderer access port |

Pieces 1 and 2 are independent of where the engine runs. Today the web engine lives in the Node bridge (`scripts/web/session.ts`, `persistState: () => {}`) and `WebChat.tsx` uses no browser storage, so browser persistence only becomes live after piece 3.

## 3. Repo facts this design rests on

- No reaction/frame code exists in `frontend/src`, the backend protocol, or any local branch. `reaction-chat-demo` (Onboard Zalo) is an in-memory demo with a `setTimeout` channel.
- The backend speaks TCP frames with numeric conversation ids and one `seq`; no `event_seq`, `frame_revision` or frame operations were found.
- A DAL contract already exists: `src/shared/ipc/dal.ts` (`dal:load`, `dal:appendPage`, `dal:saveState`), implemented for SQLite in the DB worker, with `conv_state` (cursor, last_seq, read_seq), `outbox`, `ids`.
- `cache-db.ts` (IndexedDB v2; `src/renderer/features/chat/cache/` on `main`, `.../adapters/cache/` on the layer branches) is the **renderer's UI cache**: only `messages` and `drafts`, keyed by `[identity, convId, seq]`, bounded to 200 rows per conversation, migrations one step per version. It is imported by `desktop-chat-access`, `search-core` and `search.worker`.
- **Branch state (checked 2026-11-05).** Local `main` is `849f26f`. `origin/main` as last fetched is `a4ed386`, 15 commits ahead, with refactor PRs 1–4 merged (plan, protocol, persistence, submission, attachments). The live GitHub tip could not be read from the sandbox (no credentials), so "latest" here means the last fetch; pull on the Mac to refresh.
- The persistence port `ChatPersistence` **is already on `origin/main`**: `src/chat/application/persistence.ts` (`load`, `append(batch)`, `save(snapshot)`, `flush`), imported from `shared/chat-domain.ts`. The SQLite adapter there is still flat: `src/chat/dal-store.ts` (`openChatPersistence`, over the DB-worker `PortClient`). Application folders (`chat`, `main`, `renderer`) never import each other.
- The folder moves (`chat/adapters/storage/`, `shared/domain/`, `renderer/.../adapters/cache/`) are in pushed but **unmerged** PRs 11–16 (branch 15 tip `41180d0`).
- Existing infra reused: Vitest (`vitest.stress.config.ts`, seeded `rng` in `tests/helpers/chat-model-server.ts`), Playwright (`playwright.config.ts`, `tests/e2e`), `fake-indexeddb` (devDependency), `node:sqlite`.

## 4. What is tested: sequence diagrams → tests

| Spec rule | Test | KR1 row | Tier |
|---|---|---|---|
| Seq 2: animation starts immediately; DB/network do not block it | Heavy IDB writes and stalled WS during click: 0 long tasks > 50 ms | Animation / DAL | Playwright |
| Seq 1/2: outbox saved before WS send; local write fails → nothing sent | Inject write failure: 0 frames on the wire, visible FAILED state | DAL | Vitest |
| Lost ACK → retry same `opId` unchanged | Drop ACK N times: server holds one committed event, one usage count | Sync | Vitest |
| Server rejects (CONFLICT) → retry once | Stale `base_revision` on an empty or own frame: one resend with a new `op_id` on `current.frame_revision`; a queued later tap is that retry (rebased, never failed). Second CONFLICT → server frame shown as failed | Sync | Vitest |
| Server refuses (FORBIDDEN) → owner's frame, failed | Another member owns the frame: no retry, UI ends on `current` (the owner's frame) marked failed | Sync | Vitest |
| Seq 3: fetch events after cursor, not only newer `message_seq` | Peer changes frame on #42 while offline; client converges | O2O | Vitest + Playwright |
| Receiver saves frame + contiguous cursor atomically; ACK only after save | Kill DB mid-event: cursor and ACK unchanged | O2O / DAL | Vitest |
| Received, replayed, historical frames are static | `playCalls == 0` during live receive and catch-up | O2O | Playwright |
| Duplicate / out-of-order events | Shuffle + duplicate across thousands of seeds: no loss, no dup, converge | Sync | Vitest |
| Convergence p95 | 2–3 browser contexts, 200 reactions, wall-clock p95 | Sync | Playwright |
| Spam | 20 taps/s: wire frames and rAF fps | Spam | Playwright (+ Vitest for the coalescer) |
| One DAL, two adapters | Same conformance suite on SQLite and IndexedDB | DAL | Vitest (piece 2) |

All 7 rows of the failure table in "Simple Sequence Diagrams" map to the rows above (local DB fails; ACK lost; reject; duplicate/out-of-order; uncached old message; receiver DB fails; asset not cached → static fallback, covered by an extra Playwright case that blocks the asset URL).

### Metric definitions

- **Long task:** `PerformanceObserver({type:'longtask'})` entries (browser threshold 50 ms); pass = 0 during the scenario.
- **FPS:** `requestAnimationFrame` timestamps bucketed into 1 s foreground windows; pass = >= 95% of windows >= 50 fps; min and median are also recorded.
- **Spam:** 20 taps/s for 10 s on one message. Pass = at most 2 `FRAME_SELECT/FRAME_REMOVE` frames in **any** rolling 1 s window, counted where they arrive at the fake server (so a socket inside a Worker is still counted), the last tapped frame ends confirmed, and FPS passes in the same run.
- **Convergence latency:** from `select()` returning on device A to `frameOf()` on device B showing the confirmed frame and revision. Pass = p95 <= 1000 ms. The fake server injects configurable one-way latency (default 50 ms ± 25 ms jitter).
- **O2O:** one device offline while peers make 50 frame changes, plus 5 local unsent ops that must survive `reload()`. Pass = converges after reconnect, nothing lost, no duplicate committed op, `playCalls == 0` for catch-up.
- **DAL on UI thread:** 1,000 IndexedDB writes in Chromium during interaction: 0 long tasks.

## 5. The contract and test doubles

**`ReactionHarnessClient`** (tests touch only this): `select / remove(convId, messageSeq, frameId)` returns immediately; `frameOf(convId, messageSeq)` → `{frameId, revision, state: 'pending' | 'confirmed' | 'failed'}`; `setOnline(bool)`; `reload()`; `quiesce()`; `stats()` → `{ wireFrames, playCalls, outboxSize, eventCursor }`. In the browser it is `window.__reactionHarness`.

**Spec-faithful fake server** (`tests/helpers/reaction/spec-server.ts`): dedup by actor + device + kind + id (changed content → `ID_REUSE`), owner rule (only the member who set a frame may replace or remove it; an empty frame, or one whose owner left, is open to any member; recall clears the frame and owner) → `FORBIDDEN` with current state, checked before the revision as in the server's `Decide`; `base_revision` compare-and-set → `CONFLICT` with current state, no-op events consume an `event_seq`, ordered pages through a fixed high-water mark, at-least-once fanout. Faults (seeded): drop ACK, duplicate/reorder live events, disconnect, delay.

`playCalls` counts animation plays for frames this device did not just select locally (received, caught up, from history); it must stay 0. The sender's own click still plays.

**Reference client** (test-side, not product code): follows the spec using an in-memory store with the same atomicity rules (swapped for the real adapters in piece 2); makes the Vitest sim green so the harness is proven correct before the real client exists.

**Mutants:** deliberately broken reference variants (ACK before save, no dedup, no coalescing, cursor advanced on ACK alone, auto-play on catch-up, revision downgrade). The suite must fail on every mutant.

**Oracle (after `quiesce()`):** every device's frames equal the server's; each `opId` committed at most once; usage count equals distinct committed non-noop selects; event cursor contiguous and equal to the server high-water mark; no revision ever decreases; no ops left except FAILED ones.

## 6. DAL and browser session (design handed to piece 2)

**Port and adapters.** The port is `ChatPersistence` (`load`, `append(batch)`, `save(snapshot)`, `flush`), owned by `src/chat/application/persistence.ts`. Today it has one adapter: SQLite (`src/chat/dal-store.ts` on `origin/main`; `chat/adapters/storage/dal-store.ts` once PR 12 merges), via the DB worker. Piece 2 adds a second one beside it: `indexeddb-persistence.ts` in `src/chat/` today, moved to `chat/adapters/storage/` by the same rename script when PR 12 lands (one file, cheap to move). It implements the same port in the browser. The two adapters share only the port, the plain shared values (`shared/chat-domain.ts`, moving to `shared/domain/` in PR 11; `shared/ipc/dal.ts` schemas) and one conformance suite. All durable rules (contiguous cursor, ACK alone never advances the cursor, never downgrade a revision) stay in the application layer; adapters only store atomically.

**Decision D1 — new adapter file, not a rename of `cache-db.ts`.** `cache-db.ts` is the renderer's UI cache and belongs to the renderer process; `ChatPersistence` belongs to the chat process, and the three application folders must not import each other. Renaming `cache-db.ts` into the DAL would cross that line and break `desktop-chat-access` and the search worker. So it stays as the renderer cache for now; the new adapter reuses its IndexedDB conventions (one migration step per version, `done()/committed()` helpers, tolerant row parsing, `onversionchange` close, blocked-upgrade error). When the engine runs in the browser (piece 3) the web UI can read from the engine's store and the web use of the renderer cache can be retired. **Decided 2026-11-05:** add the new adapter now; `cache-db.ts` is to be removed later as piece 4, not in piece 2. It cannot go yet because on `origin/main` the desktop panel still uses it for three jobs: (1) painting a reopened conversation before the chat process answers (`useChatCache`, `useConversationMessages`), (2) unsent drafts (`useDraft`; the SQLite `chat:loadDraft/saveDraft` channels already exist in the preload API), and (3) the search worker's local scan (`search.worker.ts`; `chat:search` exists in SQLite). Preconditions for removal: the renderer chat-access port (PRs 8 and 15) is merged and the panel reads drafts and search through it; a decision on whether instant paint is still wanted (if yes, it moves behind that port, backed by the SQLite adapter on desktop and the new IndexedDB adapter on web); and the web UI reads from the browser engine's store (piece 3). Until then, removing it would silently drop desktop drafts-from-cache, search and instant paint.

**IndexedDB adapter, schema v1** (own database per account + device, as the Notion spec asks; name `chat-<user>-<deviceId>`):

- `conv_state` (`convId`: message cursor, **event cursor**, last/read seq, delivered seq).
- `messages` (`[convId, seq]`, with optional frame fields: asset id, revision, updated by/at; no frame = revision 0).
- `outbox` (`opId`: kind `MESSAGE_SEND | FRAME_SELECT | FRAME_REMOVE`, status, base revision, depends-on, frozen payload, attempts, next try, lease).
- `ids` (last client id, recent request keys).
- Fixed tiny database `chat-session` (read **before** choosing which account database to open): `user@server → deviceId`, last active. **No credentials**, no tokens.

**Behavior.** One readwrite transaction per `append`: messages + conversation state + outbox reconcile, so a cursor never claims a message that was not stored (the same rule SQLite already enforces). Only `messages` is bounded (200 per conversation); `conv_state`, `outbox` and `ids` are never evicted, so pending work survives. Network data is fetched before a transaction starts, and the transaction promise is awaited to completion with strict durability where supported. A failed write reports `ok: false`; the application then refuses to advance the cursor or send the delivery ACK.

**Contract additions** (application + shared domain + IPC schemas): event cursor on conversation state and on `AppendBatch`/`AppendResult`; frame fields on `StoredMessage`; `OutboxEntry` becomes an op with `kind`. The SQLite adapter gets the next schema version to match, migrated atomically without overwriting a newer version.

**Conformance suite.** One Vitest suite, parameterized over adapters: the real SQLite runtime (`node:sqlite`) and `fake-indexeddb`. It checks atomic append, cursor never ahead of stored messages, outbox survives reopen and eviction, schema migration from the previous version, failed-write reporting. Only "no long task on the UI thread" needs real Chromium (section 4).

**Documented deviations from the Notion spec:** `Number` keys instead of 19-digit padded strings, because every seq in the repo is a safe integer and padding needs a mapping layer everywhere. (The earlier deviation about identity-keyed storage no longer applies: the database is per account + device.)

## 7. Spec additions that need confirmation

1. **Coalescing of unsent taps.** The spec's queue rule ("one in-flight frame op per message; later ops depend on it") would send 20 ops for 20 taps, which breaks "<= 2 req/s". Proposed rule: **coalesce + throttle per message**. At most one op in flight and at most one send every 600 ms per message; taps in between replace the single unsent dependent op (latest tap wins) and it is sent on the trailing edge. Coalescing alone is not enough: with a ~100 ms round trip it would still send about 10 ops/s. 600 ms (not 500) leaves margin for timer and network jitter in a rolling-window check. Coalescing only supersedes the user's own earlier intent. (Updated 15 Nov 2026, owner rule decided 13 Nov: a CONFLICT is retried once on the server's revision instead of rolled back; the queued tap, when there is one, is that retry.) Open choice: a per-device cap across all messages would be stricter but would also slow down reacting to several messages quickly.
2. **Backend gap.** The real backend has no frame/event protocol; client sync can only be proven against the fake until it does.

## 8. Report and commands

`pnpm test:reaction` (Vitest sim + conformance), `pnpm e2e:reaction` (Playwright), `pnpm kr1` (both, then merge into `.run/kr1-report.json` and a Markdown table). One row per KR1 line (Animation, Spam, Sync, O2O, DAL) with measured value, threshold, and pass / fail / deferred. Files: `tests/stress/reaction/`, `tests/e2e/reaction/`, `tests/helpers/reaction/`.

State after piece 1: Vitest sim green on the reference client (in-memory store with fault injection); the DAL conformance suite and the adapters arrive in piece 2, so the `dal` row reports `missing` until then; Playwright red with an explicit "harness seam missing" error (never skipped) until the refactored web exposes `window.__reactionHarness`; animation rows run and report `deferred` with recorded numbers.

## 9. Out of scope and open items

Out of scope: the real Go backend, animation work, engine-in-browser move, Electron path changes, committing anything to git.

Open (not blocking review): **base branch for piece 2**: branch from refreshed `origin/main` (the port is already there); PRs 5–16 will move files under it, so keep new files few and rename-friendly, and rebase after each merge; definition of the "noise scenario"; whether the injected latency default (50 ± 25 ms) matches the target network; whether p95 should also be reported at p50/p99 (the MVP page asks for p50/p95/p99, so the report records all three and only p95 gates).

Message sending (`MESSAGE_SEND`) is not modeled in piece 1: the fake server is seeded with messages and delivers them as `message_created` events; only frame select/remove, events, cursors and reconnect are exercised.
