# Reaction KR1 Client Harness (Piece 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the contract, a spec-faithful fake server, a reference client with mutants, a seeded Vitest sim, a Playwright suite and a KR1 report, so each KR1 line gets a measured pass / fail / deferred / missing.

**Architecture:** Tests touch only `ReactionHarnessClient`. A pure fake-server core (Notion rules) is wrapped by a seeded, virtual-time transport for Vitest and by a real-time WebSocket bridge for Playwright. A test-side reference client proves the sim green; mutants prove the sim can fail. Playwright specs run against the web app and stay red until it exposes `window.__reactionHarness`.

**Tech Stack:** TypeScript (strict), Vitest 5, Playwright 1.63, `ws` 8.22.0 (dev), existing `tests/helpers/chat-model-server.ts` (`rng`) and `tests/helpers/fake-scheduler.ts`.

**Spec:** `docs/superpowers/specs/2026-11-05-reaction-kr1-harness-design.md` (executors read it first; section numbers below refer to it). All paths are relative to `frontend/`.

## Global Constraints

- Node `>=22.12.0`, pnpm `10.33.0` (`packageManager`); real target is the Mac with Node 24. `git fetch` works only on the Mac (no GitHub credentials in the sandbox).
- Execution environment (checked 2026-11-05): the executor's shell is the user's Linux VM (aarch64, Node 22.23, `corepack` 0.36, no `pnpm` on PATH, no Playwright browsers). The main checkout's `node_modules` are darwin-arm64 builds and do not run there, so the worktree gets its own `corepack pnpm@10.33.0 install --frozen-lockfile`. Git commits in the VM need delete permission on the connected folder (git removes its lock files). `git fetch` and every Playwright run happen on the Mac unless `pnpm exec playwright install chromium` succeeds in the VM.
- Branch `test/reaction-kr1-harness` from refreshed `origin/main` (the `ChatPersistence` port is already there). Keep new files few and rename-friendly: PRs 5-16 will move files under `src/`. This plan adds no files under `src/`.
- Sequence numbers are plain `number` in client code; wire bigints are decimal strings (spec 6, Number keys). Ordering never uses timestamps.
- KR1 values, verbatim (live in `KR1` in `contract.ts`): fps >= 50 in >= 95% of 1 s foreground windows; long task > 50 ms; spam 20 taps/s for 10 s, <= 2 frame ops in any rolling 1 s; convergence p95 <= 1000 ms over 200 reactions with injected one-way latency 50 ms +/- 25 ms; offline: 50 peer changes + 5 local unsent ops; 1,000 IndexedDB writes. Frame-op throttle: at most one frame op per message every 600 ms (spec 7).
- `MESSAGE_SEND` is not modeled (spec end note): messages are seeded and arrive as `message_created` events.
- Playwright's default timeout is 30 s; every spec under `tests/e2e/reaction/` that drives load calls `test.setTimeout(120_000)`.
- Reports go to `.run/kr1/` (already git-ignored via `/.run/`). New files must pass `pnpm exec eslint` and `pnpm typecheck`.
- Commit trailers on every commit:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_016FQCbgaphYRmhg6wapyydd`.
- Test commands: unit `pnpm exec vitest run tests/unit/reaction/<file>`; stress `pnpm exec vitest run --config vitest.stress.config.ts tests/stress/reaction/<file>`; e2e `pnpm exec playwright test tests/e2e/reaction/<file>`.

## Review Focus

Spec-implied cases no spec row names; each has a test in the owning task:

1. Two devices of the same user select different frames on one message at the same instant: exactly one `APPLIED`, one `CONFLICT`, both converge (Task 5).
2. Reload while an op is `SENDING`: the same `op_id` and payload are retried and committed once (Task 4).
3. An event-page fetch fails midway through a backlog: the conversation pauses, the cursor stays contiguous, and it resumes with no gap (Task 6).
4. Removing twice (or removing with no frame): the second is a `NOOP` that consumes an `event_seq` and never resets state on replay (Tasks 2 and 6).
5. A 1,000-event backlog while live events keep arriving: pages stop at the fixed high-water mark `H`, buffered live events drain after, each event applies once (Task 6).

## File Structure

```
tests/helpers/reaction/
  contract.ts        types, wire envelopes, KR1 constants, E2EBootstrap
  stats.ts           percentile, fpsWindows, shareAtLeast, maxInRollingWindow
  report.ts          recordCheck, summarize, renderMarkdown, CLI main (self-contained, no relative imports)
  kr1-checks.json    expected check names per KR1 row
  spec-core.ts       pure server state machine (dedup, CAS, no-op, events, usage)
  spec-server.ts     seeded transport over the core: latency, faults, links, fetches
  reference-store.ts in-memory store with atomic commits and write-failure injection
  reference-client.ts reference ReactionHarnessClient (+ mutant flags added in Task 8)
  oracle.ts          checkInvariants
  sim.ts             simulate(seed, steps, opts), shared by both stress files
  ws-bridge.ts       spec server over WebSocket, real clock
tests/unit/reaction/        stats, report, spec-core, spec-server, reference-send, reference-receive, reference-sync, ws-bridge
tests/stress/reaction/      sync.stress.ts, mutants.stress.ts
tests/e2e/reaction/         target.ts, probes.ts, fixtures/, *.spec.ts
scripts/kr1.sh
docs/verification-reaction.md
```

---

### Task 1: Contract, stats and report helpers

**Files:**
- Create: `tests/helpers/reaction/{contract.ts,stats.ts,report.ts,kr1-checks.json}`
- Test: `tests/unit/reaction/stats.test.ts`, `tests/unit/reaction/report.test.ts`

**Interfaces:**
- Produces (`contract.ts`):
  - `type FrameStatus = 'pending' | 'confirmed' | 'failed'`; `interface FrameView { frameId: string | null; revision: number; status: FrameStatus }`; `interface FrameChange { convId: string; messageSeq: number; view: FrameView }`; `interface HarnessStats { wireFrames: number; playCalls: number; outboxSize: number; eventCursor: number }`. `playCalls` counts animation plays started for frames this device did not just select locally (received live, caught up, or loaded from history) and must stay 0; plays for the user's own click are not counted.
  - `interface ReactionHarnessClient { ready(): Promise<void>; select(convId: string, messageSeq: number, frameId: string): void; remove(convId: string, messageSeq: number): void; frameOf(convId: string, messageSeq: number): FrameView | null; onFrameChange(l: (c: FrameChange) => void): () => void; setOnline(online: boolean): Promise<void>; reload(): Promise<void>; quiesce(): Promise<void>; stats(): HarnessStats }`.
  - `interface E2EBootstrap { serverUrl: string; assetBaseUrl: string; userId: string; deviceId: string }` (read by the app from `window.__REACTION_E2E__`); `const KR1` (values in Global Constraints, keys: `fpsMin, fpsWindowShare, longTaskMs, spamTapsPerSec, spamSeconds, spamMaxReqPerSec, convergenceP95Ms, convergenceReactions, latencyOneWayMs, latencyJitterMs, offlinePeerChanges, offlineLocalOps, dalWrites, frameOpThrottleMs`).
  - Wire types (ids and bigints as strings, `schema_version: 1`): `FrameSelectOp { type: 'FRAME_SELECT'; op_id; conversation_id; message_seq; frame_asset_id; base_revision }`, `FrameRemoveOp` (same minus `frame_asset_id`), `WireOp`, `AckFrame { type: 'ACK'; op_id; outcome: 'APPLIED' | 'NOOP'; conversation_id; message_seq; event_seq; frame_asset_id: string | null; frame_revision }`, `RejectCode = 'CONFLICT' | 'ID_REUSE' | 'FORBIDDEN' | 'UNKNOWN_MESSAGE' | 'UNKNOWN_FRAME'`, `RejectFrame { type: 'REJECT'; op_id; code; current?: { frame_asset_id: string | null; frame_revision } }`, `ServerEvent { type: 'EVENT'; conversation_id; event_seq; kind: 'message_created' | 'frame_selected' | 'frame_removed'; message_seq; actor_user_id; actor_device_id; op_id; frame_asset_id: string | null; frame_revision; is_noop: boolean }`, `ServerFrame = AckFrame | RejectFrame | ServerEvent`.
- Produces (`stats.ts`): `percentile(values: number[], p: number): number` (nearest-rank, throws `RangeError` on empty); `fpsWindows(frameTimesMs: number[], startMs: number, endMs: number, windowMs?: number): number[]` (frames per half-open 1 s window); `shareAtLeast(values: number[], min: number): number`; `maxInRollingWindow(timesMs: number[], windowMs: number): number` (max events in any half-open `[t, t+windowMs)` starting at an event).
- Produces (`report.ts`): `type Row = 'animation' | 'spam' | 'sync' | 'o2o' | 'dal'`; `type CheckStatus = 'pass' | 'fail' | 'deferred'`; `interface Check { row: Row; name: string; measured: string; threshold: string; status: CheckStatus; tier: 'vitest' | 'playwright' }`; `recordCheck(c: Check): void` (writes `<KR1_DIR ?? '.run/kr1'>/<row>--<name>.json`, overwriting); `summarize(checks: Check[], expected: Record<Row, string[]>): { row: Row; status: CheckStatus | 'missing'; details: string }[]` (precedence fail > missing > deferred > pass; `missing` lists absent names); `renderMarkdown(rows): string`.
- `kr1-checks.json`: `animation: [fps-noise, longtasks-noise]`, `spam: [req-per-sec, last-tap-wins, fps-during-spam]`, `sync: [sim-convergence, p95-convergence]`, `o2o: [sim-catchup, e2e-catchup, no-replay-animation, offline-ops-survive-reload]`, `dal: [conformance, no-longtask-during-writes]`.

- [ ] **Step 1: Pre-flight (Mac).** `git fetch origin && git worktree add .worktrees/reaction-kr1 -b test/reaction-kr1-harness origin/main`, then in `frontend/`: `pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint`. Expected: clean; write down any failure that exists before your changes.
- [ ] **Step 2: Write failing `stats.test.ts`.** `percentile([1..100], 95) === 95`; `percentile([5], 99) === 5`; `percentile([], 50)` throws `RangeError`; 120 timestamps at `i * 1000 / 60` over `[0, 2000)` gives `fpsWindows(...) toEqual([60, 60])`; `shareAtLeast([60, 49, 55, 50], 50) === 0.75`; `maxInRollingWindow([0, 100, 200, 600, 1100], 1000) === 4`; `maxInRollingWindow([0, 500, 1000, 1500], 1000) === 2`.
- [ ] **Step 3: Write failing `report.test.ts`** using a temp `KR1_DIR`: `recordCheck` twice with the same row and name leaves one file with the latest content; `summarize` with all expected `pass` gives `pass`; one `fail` gives `fail`; none recorded gives `missing`; all `deferred` gives `deferred`; partial (some pass, some absent) gives `missing` with the absent names in `details`; `renderMarkdown` output starts with `| KR1 line | Status | Details |` and lists rows in order animation, spam, sync, o2o, dal.
- [ ] **Step 4: Run both; expect FAIL (modules missing).** `pnpm exec vitest run tests/unit/reaction`.
- [ ] **Step 5: Implement `contract.ts`, `stats.ts`, `report.ts`, `kr1-checks.json`.** `report.ts` must stay erasable-syntax TypeScript with no relative imports and a `main()` guarded by `process.argv[1] === fileURLToPath(import.meta.url)` that reads `<KR1_DIR ?? .run/kr1>/*.json` plus `kr1-checks.json` (via `import.meta.url`), prints the table, exits 1 unless every row is `pass` or `deferred`. It runs with `node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON` (works on Node 22.23; without the second flag Node prints a module-type warning because `package.json` has no `type`).
- [ ] **Step 6: Run `pnpm exec vitest run tests/unit/reaction && pnpm typecheck`, then `KR1_DIR=$(mktemp -d) node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/helpers/reaction/report.ts; echo $?`.** Expected: PASS, clean, a table with all five rows `missing`, and `1`.
- [ ] **Step 7: Commit** `test(reaction): add harness contract, stats and report helpers`.

---

### Task 2: Fake-server core (pure state machine)

**Files:**
- Create: `tests/helpers/reaction/spec-core.ts`
- Test: `tests/unit/reaction/spec-core.test.ts`

**Interfaces:**
- Consumes: wire types from `contract.ts`.
- Produces: `interface Actor { userId: string; deviceId: string }`; `createSpecCore(catalog: string[]): SpecCore` where `catalog` lists valid `frame_asset_id`s, formatted `<frameKey>@<version>`:
  - `addMember(convId: string, userId: string): void`; `seedMessages(convId: string, count: number): void` (appends `message_created` events 1..count; message seqs 1..count).
  - `apply(actor: Actor, op: WireOp, at: number): { reply: AckFrame | RejectFrame; event?: ServerEvent }` (`at` is the caller's clock, stored in `received`).
  - `eventsAfter(actor: Actor, convId: string, after: number, through: number, limit: number): ServerEvent[]` (ascending, `after < event_seq <= through`, at most `limit`); `highWater(convId: string): number`; `message(actor: Actor, convId: string, seq: number): { frame_asset_id: string | null; frame_revision: number } | null`.
  - `inspect(): { frames: Map<string, { frameId: string | null; revision: number }>; events: ServerEvent[]; ops: Map<string, number>; usage: Map<string, Map<string, number>>; received: { actor: Actor; op: WireOp; outcome: 'APPLIED' | 'NOOP' | RejectCode; at: number }[] }` (frames keyed `conv:seq`; `ops` maps each committed op id to its commit count; `usage` is userId to frameKey to count; `received` logs every `apply` call, rejections and dedup replays included).

- [ ] **Step 1: Write failing `spec-core.test.ts`** (membership: one conversation `c1`, users `u1`, `u2`, catalog `['love@1', 'fire@1']`, 5 seeded messages, so frame events start at `event_seq` 6):
  - first select with `base_revision "0"` returns `APPLIED`, `frame_revision "1"`, event kind `frame_selected`, `event_seq "6"`.
  - same `op_id` and same content again returns the identical ACK, appends no event, `usage` for the frame stays 1.
  - same `op_id` with a different frame returns `REJECT` `ID_REUSE`.
  - stale `base_revision` returns `REJECT` `CONFLICT` with `current` set to the server frame and revision; no event appended.
  - selecting the already-selected frame at the matching base returns `NOOP`, appends an event with `is_noop: true` consuming the next `event_seq`, revision and usage unchanged.
  - `remove` with no frame is `NOOP`; `remove` with a frame gives revision+1, frame `null`; a second `remove` is `NOOP` (Review Focus 4).
  - replaying an op that was `APPLIED` and is now stale still returns the original ACK (dedup precedes conflict and no-op).
  - `eventsAfter(u1, 'c1', 2, 6, 3)` returns seqs `[3, 4, 5]`; with `through = 4` returns `[3, 4]`.
  - non-member returns `FORBIDDEN`; unknown message `UNKNOWN_MESSAGE`; frame not in catalog `UNKNOWN_FRAME`.
  - `usage` counts only committed non-noop selects grouped by frame key; a later remove does not reduce it.
  - every `apply` call appends exactly one `received` entry with its outcome, including rejections and dedup replays.
- [ ] **Step 2: Run; expect FAIL.** `pnpm exec vitest run tests/unit/reaction/spec-core.test.ts`.
- [ ] **Step 3: Implement `createSpecCore`.** Dedup key is `userId + deviceId + kind + op_id` with a frozen fingerprint of the content; `event_seq` allocated from a per-conversation counter with no gaps; compare-and-set on `base_revision`.
- [ ] **Step 4: Run test, lint, typecheck; expect PASS.**
- [ ] **Step 5: Commit** `test(reaction): add spec-faithful fake server core`.

---

### Task 3: Seeded transport with latency and faults

**Files:**
- Create: `tests/helpers/reaction/spec-server.ts`
- Test: `tests/unit/reaction/spec-server.test.ts`

**Interfaces:**
- Consumes: `createSpecCore`, `rng` from `tests/helpers/chat-model-server.ts`, `createFakeScheduler` from `tests/helpers/fake-scheduler.ts`, `Scheduler` from `src/platform/scheduler`.
- Produces: `interface Faults { dropAckRate: number; duplicateEventRate: number; reorderEventRate: number; disconnectRate: number }`; `interface SpecServerOptions { random: () => number; schedule: Scheduler; now: () => number; oneWayMs: number; jitterMs: number; faults?: Partial<Faults>; catalog: string[] }` (`now` is the fake scheduler's `now` in Vitest and `Date.now` in the bridge; it feeds `apply`'s `at`); `createSpecServer(o: SpecServerOptions): SpecServer`:
  - `core: SpecCore`; `faults: Faults` (mutable, tests set to 0 to settle).
  - `connect(actor: Actor, onFrame: (f: ServerFrame) => void, onClose: () => void): { send(op: WireOp): void; close(): void }`.
  - `fetchEvents(actor: Actor, req: { convId: string; after: number; through: number; limit: number }, cb: (r: { ok: true; events: ServerEvent[]; highWater: number } | { ok: false }) => void): void`; `fetchMessage(actor: Actor, req: { convId: string; seq: number }, cb: (r: { ok: true; frameId: string | null; revision: number } | { ok: false }) => void): void` (both reply after one round trip in virtual time).
  - `failFetch(nth: number): void` (the `nth` fetch from now, 1-based, replies `{ ok: false }`; `fetchEvents` and `fetchMessage` both count).

- [ ] **Step 1: Write failing tests** with `createFakeScheduler` and `rng(1)`:
  - a frame sent by a link reaches the core after one-way latency within `[oneWayMs - jitterMs, oneWayMs + jitterMs]` (assert via scheduler time, not wall time).
  - accepted op fans out the `EVENT` to every connected link of members, including the sender's other device, and the sender receives `ACK`.
  - `dropAckRate = 1`: the event is committed and fanned out but the sender never receives `ACK`.
  - `duplicateEventRate = 1`: each live event arrives twice at each link.
  - `reorderEventRate = 1` with two back-to-back events: they arrive swapped.
  - `disconnectRate = 1`: link `onClose` fires and in-flight frames to it are lost.
  - a disconnected actor receives no live events; `fetchEvents` still returns them in order.
  - `failFetch(2)`: the first fetch succeeds, the second replies `{ ok: false }`, the third succeeds.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement.** Delay for each delivery is `oneWayMs + (random() * 2 - 1) * jitterMs`, scheduled through `schedule`; faults are decided per frame from `random`.
- [ ] **Step 4: Run test, lint, typecheck; expect PASS.**
- [ ] **Step 5: Commit** `test(reaction): add seeded fake-server transport with faults`.

---

### Task 4: Reference store and client send path

**Files:**
- Create: `tests/helpers/reaction/reference-store.ts`, `tests/helpers/reaction/reference-client.ts`
- Test: `tests/unit/reaction/reference-send.test.ts`

**Interfaces:**
- Consumes: `SpecServer`, `Actor`, contract types, `createFakeScheduler`.
- Produces (`reference-store.ts`): `interface OutboxOp { op: WireOp; status: 'PENDING' | 'SENDING' | 'RETRY' | 'FAILED'; attempts: number; dependsOn: string | null }`; `createReferenceStore(): ReferenceStore` with `snapshot(): { ops: OutboxOp[]; cursors: Map<string, number>; messages: Map<string, { frameId: string | null; revision: number }> }`; `putOp(o: OutboxOp): boolean`; `updateOp(opId: string, patch: Partial<OutboxOp>): boolean`; `applyEvents(convId: string, events: ServerEvent[], nextCursor: number, reconcileOpIds: string[]): boolean` (one atomic commit: message state, cursor, outbox removals); `failWrites(match: (kind: 'putOp' | 'updateOp' | 'applyEvents') => boolean): void` (matching writes return `false` and change nothing; call with `() => false` to clear).
- Produces (`reference-client.ts`): `type FakeClock = ReturnType<typeof createFakeScheduler>`; `interface ReferenceDeps { actor: Actor; server: SpecServer; store: ReferenceStore; clock: FakeClock; random: () => number }`; `createReferenceClient(d: ReferenceDeps): ReactionHarnessClient & { crashAndRestart(): void }`. Internal logic is synchronous inside timer callbacks (no internal promises). `quiesce()` repeats `clock.runAll()` and one microtask flush until `clock.pending() === 0` and nothing is in flight, and rejects with `did not settle` after 10,000 rounds (tests zero the faults first). `crashAndRestart` keeps only what the store holds (used by sims); `reload()` does the same as a page reload.

- [ ] **Step 1: Write failing `reference-send.test.ts`** (virtual time, server catalog `['love@1', 'fire@1', 'clap@1']`, one client, `faults` all 0 unless stated):
  - `select` returns synchronously and `frameOf` is already `{ frameId: 'love@1', revision: 0, status: 'pending' }` before any scheduler tick.
  - after `quiesce()` the view is `confirmed`, revision 1, and `stats().outboxSize === 0`.
  - outbox row is committed before any frame is sent: with `failWrites(k => k === 'putOp')`, after `quiesce()` the server core has zero ops, `stats().wireFrames === 0`, and `frameOf(...).status === 'failed'`.
  - with `server.faults.dropAckRate = 1` until the client has sent the op 3 times (`stats().wireFrames === 3`), then `0`: after `quiesce()` the server committed the op once (`inspect().ops.get(opId) === 1`), every resend carried the same `op_id` and fields, view `confirmed`.
  - `CONFLICT` (another actor changed the frame first): view ends on the server frame and revision, outbox empty.
  - coalesce + throttle (spec 7): 20 `select` calls on one message with rotating frames, one every 50 ms of virtual time for 1 s; over this device's `inspect().received` times, `maxInRollingWindow(times, 1000) <= 2` and consecutive arrivals are `>= 600 - 2 * jitterMs` apart; after `quiesce()` the server's frame equals the last tapped frame.
  - throttle is per message: one `select` on each of 5 different messages within 50 ms all reach the server within one round trip.
  - Review Focus 2: call `reload()` while an op is `SENDING` (after send, before ACK); after `quiesce()` the server saw the same `op_id` with the same payload and committed it once.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement the store and the send path.** Order per spec 4: update view, `putOp` (refuse → `failed`, send nothing), mark `SENDING`, send. Coalesce + throttle: per message, at most one op in flight and at most one send every `KR1.frameOpThrottleMs` (600 ms); taps in between replace the single unsent dependent op (latest tap wins, new `op_id`, `base_revision` finalized when the predecessor confirms), which is sent on the trailing edge. Retries reuse the exact stored op with capped backoff and jitter from `random`.
- [ ] **Step 4: Run test, lint, typecheck; expect PASS.**
- [ ] **Step 5: Commit** `test(reaction): add reference store and client send path`.

---

### Task 5: Reference client receive path

**Files:**
- Modify: `tests/helpers/reaction/reference-client.ts`
- Test: `tests/unit/reaction/reference-receive.test.ts`

**Interfaces:**
- Consumes: Task 4 client and store; `SpecServer.fetchEvents`, `fetchMessage`.
- Produces: no new exports; `ReactionHarnessClient.onFrameChange`, `stats().playCalls` (always 0 in the reference: nothing plays on receive), `stats().eventCursor` now meaningful.

- [ ] **Step 1: Write failing `reference-receive.test.ts`** (two clients A and B, same conversation):
  - A selects; B's `frameOf` becomes `confirmed` at the new revision, `onFrameChange` fired once, `stats().playCalls === 0`.
  - the event and the new cursor reach the store in one `applyEvents` call (assert by counting `applyEvents` calls per event).
  - a duplicate and a stale (lower revision) event are ignored: view and cursor unchanged.
  - event `C+2` arrives before `C+1`: it is buffered, `fetchEvents` is requested for the gap, then both apply in order; cursor ends contiguous.
  - an event for a message not in the local store: the client calls `fetchMessage` first, then merges without downgrading, then advances the cursor; with `failFetch(1)` the conversation pauses and the cursor does not advance.
  - receiver store refuses the write (`failWrites(k => k === 'applyEvents')`): cursor and view stay unchanged; after clearing the failure and a reconnect the event applies once.
  - Review Focus 1: A and B (same user, two devices) select different frames on one message at the same virtual instant: exactly one `APPLIED` and one `CONFLICT` in server `inspect().received`, and after `quiesce()` both views equal the server frame and revision.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement receive.** Apply `C+1` only, atomically with state and reconciling the matching outbox op by `op_id`; an ACK alone never advances the cursor; buffer gaps within a bound; a stale revision still consumes its contiguous event.
- [ ] **Step 4: Run test, lint, typecheck; expect PASS.**
- [ ] **Step 5: Commit** `test(reaction): add reference client receive path`.

---

### Task 6: Reconnect, offline catch-up and backlog

**Files:**
- Modify: `tests/helpers/reaction/reference-client.ts`
- Test: `tests/unit/reaction/reference-sync.test.ts`

**Interfaces:**
- Consumes: Tasks 4 and 5. Produces: working `setOnline(false | true)` and `reload()` reconnect procedure of spec 3 (restore store, buffer live events, fetch pages through fixed `H`, drain buffer, retry pending ops unchanged).

- [ ] **Step 1: Write failing `reference-sync.test.ts`:**
  - B offline; A makes 50 changes on 50 messages; B online: after `quiesce()` B's views equal the server's, `stats().eventCursor === highWater`, `playCalls === 0`.
  - B offline with 5 local unsent selects, then `reload()` then online: all 5 survive, are sent with their original `op_id`s, each committed once.
  - Review Focus 3: seed a 1,000-event backlog, `failFetch(2)` (the second page request): the conversation pauses, cursor is contiguous at the last applied event; after the next reconnect it resumes and ends at `highWater` with no gap or duplicate application.
  - Review Focus 4: client removes twice; the second `NOOP` event is replayed on a fresh device; state stays "no frame" and revision does not move.
  - Review Focus 5: during a 1,000-event catch-up, A keeps selecting on other messages; every page request uses the same `through` value captured at the start, buffered live events drain afterwards, and each event is applied exactly once (count `applyEvents` per `event_seq`).
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement the reconnect path** per spec 3; page size 50.
- [ ] **Step 4: Run test, lint, typecheck; expect PASS.**
- [ ] **Step 5: Commit** `test(reaction): add reference client reconnect and catch-up`.

---

### Task 7: Oracle and seeded convergence sim

**Files:**
- Create: `tests/helpers/reaction/oracle.ts`, `tests/helpers/reaction/sim.ts`, `tests/stress/reaction/sync.stress.ts`

**Interfaces:**
- Consumes: Tasks 2-6, `recordCheck`.
- Produces: `checkInvariants(server: SpecServer, clients: { client: ReactionHarnessClient; store: ReferenceStore; convIds: string[] }[]): string[]` (empty means all hold). Invariants (spec 5): every device's frames equal the server's; each `op_id` committed at most once; `usage` equals distinct committed non-noop selects; each cursor contiguous and equal to the server high-water; no revision ever decreased (the oracle keeps a per-message high-water of revisions seen via `onFrameChange`); no ops left except `FAILED`; `stats().playCalls === 0` on every device; one device never sends one logical action (kind, message, frame, `base_revision`) under two different `op_id`s (from `inspect().received`).
- Produces: `simulate(seed: number, steps: number, opts?: { profile?: 'mixed' | 'offline' }): Promise<{ violations: string[]; wireTimes: number[] }>` exported from `tests/helpers/reaction/sim.ts` (a helper, not a test file, so `mutants.stress.ts` can import it without re-registering tests).

- [ ] **Step 1: Write `sim.ts` and `sync.stress.ts` (the test fails until the sim exists).** 3 devices (2 users), 5 messages, steps 3,000 chosen from `rng(seed)`: select, remove, `setOnline` toggle, `reload`/`crashAndRestart`, deliver, advance timers, store write failure window; faults at rates 0.1 drop-ACK, 0.1 duplicate, 0.1 reorder, 0.02 disconnect. Profile `offline` keeps one device offline for most of the run (it makes local ops and reloads while offline) and reconnects only at settle. Settle: zero all faults and failures, reconnect everyone, `quiesce()`. `it.each(SEEDS)` per profile (`STRESS_SEEDS` default 40, as `chat-engine.stress.ts`) expects `violations` to equal `[]`. In `afterAll`, record `sync/sim-convergence` (profile `mixed`) and `o2o/sim-catchup` (profile `offline`) with `measured: "<passed>/<total> seeds"`, `threshold: "all seeds converge"`, `status: 'pass'` only if every seed passed, `tier: 'vitest'`.
- [ ] **Step 2: Run `pnpm exec vitest run --config vitest.stress.config.ts tests/stress/reaction/sync.stress.ts`.** If it fails, fix the reference client (the sim found a real bug), not the oracle. Expected final: PASS for 40 seeds.
- [ ] **Step 3: Lint, typecheck; commit** `test(reaction): add convergence oracle and seeded sync sim`.

---

### Task 8: Mutant clients

**Files:**
- Modify: `tests/helpers/reaction/reference-client.ts`, `tests/helpers/reaction/sim.ts`
- Create: `tests/stress/reaction/mutants.stress.ts`

**Interfaces:**
- Produces: `interface ReferenceFlags { ackBeforeSave: boolean; retryWithNewId: boolean; noCoalesce: boolean; cursorOnAck: boolean; autoplayOnCatchup: boolean; downgradeRevision: boolean }` (all default false) accepted as `flags?: Partial<ReferenceFlags>` on `ReferenceDeps`; `detectMutant(name: keyof ReferenceFlags, seeds: number[]): boolean` in `mutants.stress.ts`.
- Behavior of each flag: `ackBeforeSave` sends before the outbox commit; `retryWithNewId` gives each retry a fresh `op_id`; `noCoalesce` sends every tap, one after another, with no coalescing and no throttle; `cursorOnAck` advances the cursor from an ACK alone; `autoplayOnCatchup` increments `playCalls` for received and replayed events; `downgradeRevision` applies lower-revision events.

- [ ] **Step 1: Write failing `mutants.stress.ts`.** `it('baseline (no flags) is not flagged')` expects `detectMutant` equivalent for `{}` is false; `it.each(Object.keys(flags))('%s is caught', ...)` expects `true`. Detection: `simulate` violations from the oracle (this catches `retryWithNewId` through the one-action-one-id invariant, `downgradeRevision` through revision monotonicity, `autoplayOnCatchup` through `playCalls`, `cursorOnAck` through convergence), plus targeted checks — `ackBeforeSave`: store write refused yet server received the op; `noCoalesce`: `maxInRollingWindow(wireTimes, 1000) > 2` in the 20-taps scenario. If a mutant is not caught, strengthen the scenario, never loosen the oracle.
- [ ] **Step 2: Run; expect FAIL** (flags do not exist).
- [ ] **Step 3: Add the flags to the reference client** and extend `simulate`'s `opts` with `flags?: Partial<ReferenceFlags>`.
- [ ] **Step 4: Run `mutants.stress.ts` and `sync.stress.ts`; expect PASS** (every mutant caught, baseline still clean).
- [ ] **Step 5: Lint, typecheck; commit** `test(reaction): add mutant clients that the suite must catch`.

---

### Task 9: WebSocket bridge for Playwright

**Files:**
- Create: `tests/helpers/reaction/ws-bridge.ts`
- Modify: `package.json` (devDependencies), `pnpm-lock.yaml`
- Test: `tests/unit/reaction/ws-bridge.test.ts`

**Interfaces:**
- Produces: `startSpecWsServer(o: { port?: number; catalog: string[]; oneWayMs?: number; jitterMs?: number; seed?: number }): Promise<SpecWsServer>` with `SpecWsServer { url: string; assetBaseUrl: string; core: SpecCore; connections(): Actor[]; arrivals(deviceId: string): { type: string; at: number }[]; inject(actor: Actor, op: WireOp): AckFrame | RejectFrame; close(): Promise<void> }`. `arrivals` records `Date.now()` when a frame reaches the socket, before injected latency, so counting works even when the app opens its socket inside a Worker. `inject` applies an op straight to the core and fans out its event (bulk peer changes that bypass any client throttle). The same HTTP server answers `GET /frames/<frame_asset_id>.svg` with a small static SVG; `assetBaseUrl` is `http://127.0.0.1:<port>/frames/`. Connect with `ws://127.0.0.1:<port>/?user=<userId>&device=<deviceId>`; text JSON frames: client to server `WireOp`, `{ type: 'FETCH_EVENTS', req_id, conversation_id, after, through, limit }`, `{ type: 'FETCH_MESSAGE', req_id, conversation_id, message_seq }`; server to client `ServerFrame`, `{ type: 'FETCH_EVENTS_OK', req_id, events, high_water }`, `{ type: 'FETCH_MESSAGE_OK', req_id, frame_asset_id, frame_revision }`. Real clock: build the `Scheduler` from `setTimeout`.

- [ ] **Step 1: Add dev dependencies** `pnpm add -D -E ws@8.22.0 @types/ws@8.18.2` (same versions already in the lockfile as transitive deps; the lockfile diff should only add direct entries).
- [ ] **Step 2: Write failing `ws-bridge.test.ts`:** client 1 sends `FRAME_SELECT` and receives `ACK` `APPLIED`; client 2 (same conversation, other device) receives the `EVENT`; `FETCH_EVENTS` returns the page with `high_water`; a non-member connection gets `REJECT` `FORBIDDEN`; `arrivals('d1')` lists the `FRAME_SELECT` with a timestamp; `connections()` lists both devices and drops one after its socket closes; `inject` produces an `EVENT` on connected sockets; `GET /frames/love@1.svg` returns 200 `image/svg+xml`; `await close()` leaves no open handles (test ends without hanging).
- [ ] **Step 3: Run; expect FAIL. Implement; run; expect PASS.**
- [ ] **Step 4: Lint, typecheck; commit** `test(reaction): serve the fake server over WebSocket for e2e`.

---

### Task 10: Playwright infra and measurement self-check

**Files:**
- Create: `tests/e2e/reaction/target.ts`, `tests/e2e/reaction/probes.ts`, `tests/e2e/reaction/fixtures/probe.html`, `tests/e2e/reaction/measure-selfcheck.spec.ts`

**Interfaces:**
- Produces (`probes.ts`): `installProbes(context: BrowserContext): Promise<void>` (init script collecting `window.__kr1 = { frames: number[]; longTasks: { start: number; duration: number }[] }` from `requestAnimationFrame` timestamps and `PerformanceObserver({ type: 'longtask', buffered: true })`); `readProbes(page: Page): Promise<{ frames: number[]; longTasks: { start: number; duration: number }[] }>`. (Frame ops are counted at the bridge with `arrivals`, not with `page.on('websocket')`, which does not see sockets opened inside Workers.)
- Produces (`target.ts`): `startTarget(): Promise<{ url: string; close(): Promise<void> }>` (uses `REACTION_TARGET_URL` if set, else `startWebServer` from `scripts/web/server` with `assetsDir: '.run/web-chat/client'`, `port: 0`); `openDevice(browser: Browser, target: { url: string }, boot: E2EBootstrap): Promise<{ context: BrowserContext; page: Page }>` (new context with `bypassCSP: true`, because the current web server's CSP `connect-src 'self'` would block the bridge's port; sets `window.__REACTION_E2E__` via init script, installs probes, loads the URL); `requireHarness(page: Page): Promise<void>` polls up to 10 s for `window.__reactionHarness`, then throws `Error` with message starting `harness seam missing: window.__reactionHarness is undefined` and pointing to spec section 5, else awaits `window.__reactionHarness.ready()`.

- [ ] **Step 1: Write failing `measure-selfcheck.spec.ts`** on `fixtures/probe.html` (served with `page.route`): idle page for 3 s gives `longTasks.length === 0` and `shareAtLeast(fpsWindows(frames, 0, 3000), 50) >= 0.95`; page with a 120 ms busy loop gives at least one long task with `duration > 50`; `requireHarness` on a page that defines a stub seam after 2 s resolves; `requireHarness` on a page without the seam rejects with the message above.
- [ ] **Step 2: Run `pnpm exec playwright test tests/e2e/reaction/measure-selfcheck.spec.ts`; expect FAIL** (modules missing).
- [ ] **Step 3: Implement the helpers and fixture.**
- [ ] **Step 4: Run; expect PASS** (4 tests).
- [ ] **Step 5: Lint, typecheck; commit** `test(reaction): add Playwright probes and measurement self-check`.

---

### Task 11: Spam and animation-baseline specs

**Files:**
- Create: `tests/e2e/reaction/spam.spec.ts`, `tests/e2e/reaction/animation-baseline.spec.ts`

**Interfaces:**
- Consumes: Tasks 9 and 10 (`SpecWsServer.arrivals`), `KR1`, `recordCheck`, `maxInRollingWindow`, `fpsWindows`, `shareAtLeast`.

- [ ] **Step 1: Write `spam.spec.ts`.** Start `startSpecWsServer` (catalog `['love@1','laugh@1','fire@1','party@1','heart@1','clap@1']`, one conversation, 10 seeded messages, `oneWayMs 50`, `jitterMs 25`), `startTarget`, one device. After `requireHarness`, run inside the page a `setInterval` of 50 ms for 10 s calling `harness.select` on message 1 with rotating frames (20 taps/s), then `await harness.quiesce()`. Capture `start`/`end` with the page's `performance.now()` (the rAF timeline). Assertions: the frame-op arrivals for this device (`arrivals(deviceId)` filtered to `FRAME_SELECT`/`FRAME_REMOVE`) are non-empty and `maxInRollingWindow(times, 1000) <= 2`; `harness.frameOf(conv, 1)` equals the last tapped frame with status `confirmed`; `shareAtLeast(fpsWindows(frames, start, end), 50) >= 0.95`. Call `recordCheck` for `spam/req-per-sec`, `spam/last-tap-wins`, `spam/fps-during-spam` before asserting, so failures still show measured values.
- [ ] **Step 2: Write `animation-baseline.spec.ts`.** Same setup; "noise scenario" placeholder: for 10 s run an in-page chatter loop (5 ms of work every 50 ms) while tapping at 20 taps/s across 10 messages. Record `animation/fps-noise` (`measured`: min and median fps) and `animation/longtasks-noise` (`measured`: count) with `status: 'deferred'` regardless of the numbers (spec 4: animation deferred); assert only that probes returned data.
- [ ] **Step 3: Run both against the built web app** (`pnpm web:build` first). Expected: both FAIL with `harness seam missing: window.__reactionHarness is undefined` (the intended red state, spec 8); no `.run/kr1/spam--*.json` files appear. Do not build a fake page that implements the seam: the Task 10 self-check and the Vitest sim are the correctness evidence for the measurements.
- [ ] **Step 4: Lint, typecheck; commit** `test(reaction): add spam and animation-baseline e2e specs`.

---

### Task 12: Sync p95, offline catch-up and UI-thread specs

**Files:**
- Create: `tests/e2e/reaction/sync-p95.spec.ts`, `tests/e2e/reaction/offline-catchup.spec.ts`, `tests/e2e/reaction/dal-ui-thread.spec.ts`

**Interfaces:**
- Consumes: Tasks 9 and 10; `core.inspect()`, `core.highWater()`, `connections()`, `inject()` from the bridge.

- [ ] **Step 1: Write `sync-p95.spec.ts`.** Two contexts A and B (users `u1`, `u2`, same conversation, 200 seeded messages). For `i` in `1..KR1.convergenceReactions`, one every 100 ms (about 20 s, so the test measures convergence, not a burst queue), A calls `select(conv, i, frame)` and records `Date.now()` right after it returns; B's `onFrameChange` records `Date.now()` when message `i` shows that frame as `confirmed`. Latency = B time minus A time. Assert `percentile(latencies, 95) <= 1000`; `recordCheck('sync/p95-convergence')` with `measured: "p95=<n>ms p50=<n>ms p99=<n>ms"`; fail if any message never converges within 5 s.
- [ ] **Step 2: Write `offline-catchup.spec.ts`.** B offline (`harness.setOnline(false)` plus `context.setOffline(true)`), then assert `connections()` no longer lists B's device (Playwright's offline mode does not reliably close open WebSockets, so the test must prove B really disconnected); peer changes `KR1.offlinePeerChanges` are made with `inject` as user `u1`; B creates `KR1.offlineLocalOps` local selects and `reload()`s; B back online, `quiesce()`. Assert: B's `frameOf` equals `core.inspect().frames` for all touched messages; `stats().playCalls === 0`; `stats().eventCursor === core.highWater(conv)`; every local op id committed exactly once (`inspect().ops`); `outboxSize === 0`. Also with asset URLs blocked (`context.route(boot.assetBaseUrl + '**', r => r.abort())`) selects and receives still confirm. Record `o2o/e2e-catchup`, `o2o/no-replay-animation`, `o2o/offline-ops-survive-reload`.
- [ ] **Step 3: Write `dal-ui-thread.spec.ts`.** Device B offline (checked with `connections()`); `inject` `KR1.dalWrites` (1,000) frame changes across 200 messages; B online and catches up, which makes at least 1,000 local writes through the receive path (the harness cannot count writes directly, and client-side selects would be coalesced). Assert, for the catch-up interval only, `readProbes(page).longTasks.length === 0`, `stats().eventCursor === core.highWater(conv)` and `playCalls === 0`; `recordCheck('dal/no-longtask-during-writes')` with the long-task count and catch-up duration.
- [ ] **Step 4: Run all three; expect FAIL** with `harness seam missing` (red by design) and no spurious errors (no timeouts, no unhandled rejections from the bridge: `close()` runs in `afterAll`).
- [ ] **Step 5: Lint, typecheck; commit** `test(reaction): add sync p95, offline catch-up and DAL UI-thread e2e specs`.

---

### Task 13: Commands, report run and docs

**Files:**
- Create: `scripts/kr1.sh`, `docs/verification-reaction.md`
- Modify: `package.json` (scripts)

**Interfaces:**
- Produces scripts: `"test:reaction": "vitest run tests/unit/reaction && vitest run --config vitest.stress.config.ts tests/stress/reaction"`, `"e2e:reaction": "pnpm web:build && playwright test tests/e2e/reaction"`, `"kr1": "bash scripts/kr1.sh"`. `kr1.sh` removes `.run/kr1`, runs both scripts without stopping at the first failure, then `node --experimental-strip-types tests/helpers/reaction/report.ts`, writes `.run/kr1-report.json` and `.run/kr1-report.md`, exits non-zero if any run or any row failed.

- [ ] **Step 1: Add scripts and `kr1.sh`.**
- [ ] **Step 2: Write `docs/verification-reaction.md`:** how to run each script, how to read the table (pass / fail / deferred / missing), the bootstrap contract (`window.__REACTION_E2E__` in, `window.__reactionHarness` out, method list from `contract.ts`), and the note that `dal` stays `missing` until piece 2.
- [ ] **Step 3: Run `pnpm test:reaction`.** Expected: PASS (unit + stress, mutants all caught).
- [ ] **Step 4: Run `pnpm kr1`.** Expected output table: `animation` missing, `spam` missing, `sync` missing (`sim-convergence` pass, `p95-convergence` absent), `o2o` missing (`sim-catchup` pass, others absent), `dal` missing; Playwright output contains `harness seam missing`; exit code non-zero. `missing` here is the intended state, not a failure of this plan.
- [ ] **Step 5: Run `pnpm typecheck && pnpm exec eslint tests scripts` and the full `pnpm test --no-file-parallelism`.** Expected: clean, and no regressions versus the pre-flight baseline (Task 1 Step 1).
- [ ] **Step 6: Commit** `test(reaction): add kr1 command, report and verification doc`.
