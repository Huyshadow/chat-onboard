# Reaction animations on a ThorVG worker — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reactions animate (Lottie, drawn by ThorVG WASM in a Web Worker on OffscreenCanvas): hover loop in the
picker, small play on click, big play on a 400 ms long press, and one small play per unread period for the message
author when the pill is seen.

**Architecture:** Renderers are classes behind one `ReactionRenderer` interface, made by `ReactionRendererFactory`; the default `ThorvgWorkerRenderer` talks to 2 module workers running dotlottie-web's `DotLottie` with a
bundled wasm; each play transfers a fresh `<canvas>`. The engine (`frames.ts`) learns a per-message `playedRev`
(stored in SQLite v6 / IndexedDB v4) and exposes `unplayed` on the view; the page plays it once when the pill is
visible and the window active, then calls `markReactionPlayed`.

**Tech Stack:** TypeScript, React, Vite (`?worker&url`, `?url`, `import.meta.glob`), `@lottiefiles/dotlottie-web`
0.82.1, vitest (node + happy-dom), Playwright, node:sqlite, IndexedDB.

**Spec:** `docs/superpowers/specs/2026-11-25-reaction-lottie-worker-design.md` ·
**Handoff (code facts, decisions):** `docs/superpowers/plans/2026-11-25-reaction-lottie-worker-handoff.md`

All paths below are relative to `frontend/` unless they start with `docs/` or `research_notes/`.

## Global Constraints

- CSP: only change is `'wasm-unsafe-eval'` added to `script-src`. No `blob:` worker, no CDN wasm.
- Workers load like `search-client.ts`: `?worker&url` + `trustedWorkerUrl`, `{ type: 'module' }`.
- Pool of **2** workers, lazily started, round-robin per play. Caps: **40 small**, **1 big** group. Animation at **60 fps**.
- Canvas pixel size = CSS size × `devicePixelRatio`.
- `prefers-reduced-motion: reduce` → no plays, static image only.
- Long press = **400 ms**; the tap is sent at the 400 ms mark; the following pointer up / click is swallowed.
- Any animation failure → static image (glyph if the image is missing too), logged once; never throws into tap/send.
- Assets: `src/renderer/assets/reactions/<key>/{idle.webp,hover.json,center.json,effect.json,activate.json}` — gitignored,
  copied by `scripts/import-reaction-assets.mjs`; never committed. Any file may be missing.
- Mapping: like→`02_Thumbs_Up`, heart→`01_Red_Heart`, haha→`07_Beaming_Face`, wow→`14_Star_Struck`(check exact
  folder name), sad→`12_Crying_Face`, angry→`11_Face_with_Symbols`; source
  `~/Desktop/Onboarding_Project/telegram-lottie-v7.4.4/reactions/{json/<dir>/*.json, <dir>/idle.webp}`.
- SQLite: new migration V6 only (V1–V5 are immutable). IndexedDB: `CHAT_DB_VERSION` 3 → 4. No server/Postgres change.
- Receiver: 0 plays on arrival (live or catch-up); ≤ 1 play per message per unread period, only when seen; history-loaded
  reactions never play. `HarnessStats.playCalls` must still be 0 and the `autoplayOnCatchup` mutant still caught.
- Repo rules for every agent: never run `git stash`, `git reset --hard` or `git checkout .`; `set -o pipefail` when
  piping test output; never weaken a test assertion to make it pass.

## Review Focus

1. **Second worker URL under Trusted Types (prod).** `createWorkerUrlFactory` builds its policy once, bound to the
   *first* allowed URL, so the animation worker URL would be refused in the packaged app while dev (no TT) works.
   Expected: both workers start. → T2 Step 1 test.
2. **Receiver race: a reaction lands before the stored `playedRev` is read.** Expected: no play of an old reaction
   after restart. `unplayed` stays null until the message is hydrated. → T6 test `stays null until stored playedRev is known`.
3. **Long press then release over the same button fires a click.** Expected: exactly 1 tap, not 2. → T5 test.
4. **Canvas reused after transfer / unmount mid-play** (scroll a row away while it plays). Expected: no throw, the
   worker drops the animation, no leak in the cap count. → T1 test `unmount releases the slot`, T3 test.
5. **Assets folder empty (CI, fresh clone).** Expected: build and all unit tests pass; pill shows glyphs; perf e2e
   skips with a clear message. → T4 test `missing files return null`, T9 skip.

---

## Branches, waves, PRs (for the orchestrator)

- Stack base: `feat/reaction-lottie-worker` (spec + handoff + this plan).
- Each task runs in its own worktree on branch `feat/rlw-<n>-<name>` from the current top of the stack.
- After each wave, the orchestrator rebases the wave's branches into one linear stack in this order:
  `t1-anim-pool → t4-assets → t6-engine-played → t7-durable-played` (wave 1), `→ t2-worker → t3-component` (wave 2),
  `→ t5-sender-ui → t8-receiver-ui → t9-perf` (wave 3). One stacked draft PR per branch, each based on the previous
  branch (`gh pr list --head <branch>` first; read PR numbers from `gh pr create` output; never predict them).
- Wave 3: T5 and T8 both touch `FramePicker.tsx`; T5 owns the picker menu and `ReactChip`'s icon anchors, T8 owns
  `ReactChip` props for `unplayed` and `MessageRow`. Rebase conflicts are resolved by the orchestrator.

## File map

| File | Task | Responsibility |
|---|---|---|
| `src/renderer/features/chat/adapters/reaction-anim/renderer.ts` (new) | T1 | `ReactionRenderer` interface + shared types |
| `src/renderer/features/chat/adapters/reaction-anim/renderer-factory.ts` (new) | T1 | `ReactionRendererFactory` (register/create/fromEnvironment), `StaticRenderer` |
| `src/renderer/features/chat/adapters/reaction-anim/protocol.ts` (new) | T1 | Page↔worker message types (zod `WorkerReply`) |
| `src/renderer/features/chat/adapters/reaction-anim/thorvg-worker-renderer.ts` (new) | T1 | `ThorvgWorkerRenderer` (default): pool, caps, reduced motion |
| `src/renderer/features/chat/presentation/reactions/renderer-context.tsx` (new) | T1 | `ReactionRendererContext`, `useReactionRenderer()` |
| `src/renderer/features/chat/adapters/reaction-anim/reaction-lottie.worker.ts` (new) | T2 | `DotLottie` + bundled wasm, 60 fps loop, frame counts |
| `src/renderer/lib/trusted-worker.ts` | T2 | Policy allows every URL passed through the factory |
| `src/main/adapters/security/csp.ts` | T2 | `'wasm-unsafe-eval'` in `script-src` |
| `scripts/import-reaction-assets.mjs` (new), `.gitignore` | T4 | Copy Telegram stand-ins into the gitignored folder |
| `src/renderer/features/chat/presentation/reactions/reaction-assets.ts` (new) | T4 | `reactionAsset(key, file)` via `import.meta.glob` |
| `src/renderer/features/chat/presentation/components/ReactIcon.tsx` (new) | T4 | Static `idle.webp`, glyph fallback |
| `src/renderer/features/chat/presentation/components/ReactionLottie.tsx` (new) | T3 | Static image + transient canvas play |
| `src/renderer/features/chat/presentation/components/FramePicker.tsx` | T4, T5, T8 | Icons, hover/click/long press, receiver play |
| `src/chat/application/react-rows.ts`, `frames.ts`, `frame-store.ts`, `frame-contract.ts` | T6 | `playedRev`, `unplayed`, `markPlayed`, `needStored` |
| `src/shared/domain/chat-domain.ts`, `chat-view.ts` | T6, T7, T8 | Shared `playedRev`, `StoredMessage.reactionRev`, `ChatViewReacts.unplayed` |
| `src/db/adapters/sqlite/{schema,database,reactions}.ts`, `src/db/runtime.ts` | T7 | V6, insert baseline, `markReactionPlayed`, `dal:` route |
| `src/chat/adapters/storage/{indexeddb-schema,indexeddb-store}.ts` | T7 | v4, same rules |
| `src/chat/application/reaction-storage.ts` | T7 | `markReactionPlayed` on the interface |
| `src/chat/frames-wiring.ts`, browser runtime, desktop bridge, `MessageRow.tsx` | T8 | Plumbing view + action both runtimes |
| `tests/e2e/reaction/animation-load.spec.ts` (new) | T9 | 40 small + 1 big perf check |

---

### Task 1: Renderer interface + factory + ThorVG pool client (wave 1)

**Why classes + factory (user, 25 Nov):** ThorVG-in-a-worker is the **default** renderer. A second renderer
(CSS-driven reactions) will be injected later to benchmark against it. Every renderer is a class behind one
interface, created by one factory, so a renderer can be swapped without touching the components.

**Files:**
- Create: `src/renderer/features/chat/adapters/reaction-anim/renderer.ts` (interface, shared types),
  `.../reaction-anim/renderer-factory.ts` (`ReactionRendererFactory`, `StaticRenderer`),
  `.../reaction-anim/protocol.ts`, `.../reaction-anim/thorvg-worker-renderer.ts` (`ThorvgWorkerRenderer`),
  `src/renderer/features/chat/presentation/reactions/renderer-context.tsx` (`ReactionRendererContext`, `useReactionRenderer()`)
- Test: `tests/component/reaction-renderer-factory.test.ts`, `tests/component/thorvg-worker-renderer.test.ts`
  (happy-dom; fake `Worker`; canvas stub with `transferControlToOffscreen`)

**Interfaces:**
- Produces (protocol.ts):
  ```ts
  export type PlayMsg = { type: 'play'; id: number; canvas: OffscreenCanvas; src: string; width: number; height: number; dpr: number; loop: boolean };
  export type StopMsg = { type: 'stop'; id: number };
  export type WorkerRequest = PlayMsg | StopMsg;
  // ended: played through (loop false) or stopped; frames/ms = frames drawn and time since the first frame.
  export const WorkerReply: z.ZodType<
    | { type: 'ended'; id: number; frames: number; ms: number }
    | { type: 'failed'; id: number; reason: string }>;
  ```
- Produces (renderer.ts):
  ```ts
  export type RendererKind = 'thorvg-worker' | 'css' | 'static';
  export type AnimSize = 'small' | 'big';
  export type ReactionClipFile = 'hover.json' | 'center.json' | 'effect.json' | 'activate.json';
  // The renderer owns its drawing surface: it mounts it inside `host` (ThorVG: a fresh <canvas>; CSS: its own
  // elements) and removes it when the play ends, stops or fails. Callers never create canvases.
  export interface PlayRequest { host: HTMLElement; reactKey: string; file: ReactionClipFile; src: string;
    width: number; height: number; loop: boolean; size: AnimSize; group?: string }
  export interface PlayResult { outcome: 'ended' | 'stopped' | 'failed'; frames: number; ms: number }
  export interface PlayHandle { stop(): void; done: Promise<PlayResult> }
  export interface RendererStats { small: number; big: number; refused: number; failed: number }
  export interface ReactionRenderer { readonly kind: RendererKind; play(r: PlayRequest): PlayHandle | null; stats(): RendererStats; dispose(): void }
  export interface RendererOptions { reducedMotion?: () => boolean; dpr?: () => number; log?: (event: string, f?: object) => void }
  ```
- Produces (thorvg-worker-renderer.ts, default):
  ```ts
  export class ThorvgWorkerRenderer implements ReactionRenderer {
    readonly kind = 'thorvg-worker';
    constructor(opts?: RendererOptions & { makeWorker?: () => Worker; poolSize?: number }); // poolSize default 2
  }
  ```
- Produces (renderer-factory.ts):
  ```ts
  export class StaticRenderer implements ReactionRenderer { readonly kind = 'static'; } // play → null always
  export class ReactionRendererFactory {
    static readonly DEFAULT: RendererKind; // 'thorvg-worker'
    static register(kind: RendererKind, make: (opts: RendererOptions) => ReactionRenderer): void;
    static create(kind?: RendererKind, opts?: RendererOptions): ReactionRenderer; // unknown/unregistered kind or a throwing maker → StaticRenderer + log once
    static fromEnvironment(): RendererKind; // ?reactionRenderer=<kind> in location.search, else VITE_REACTION_RENDERER, else DEFAULT
  }
  ```
  `thorvg-worker` and `static` are registered by the factory module itself; the later CSS renderer only adds a
  class + one `register('css', …)` call. `renderer-context.tsx`: `ReactionRendererContext` holds one renderer
  created with `ReactionRendererFactory.create(ReactionRendererFactory.fromEnvironment())` (lazily, once per page);
  `useReactionRenderer()` reads it; tests and the bench page pass their own via the provider.
- `ThorvgWorkerRenderer.play` returns null when: reduced motion, small cap (40) reached, worker could not start, or
  `transferControlToOffscreen` throws. A `big` play with a different `group` stops every running big play first
  (plays sharing a `group` — effect + activate — run together). `done` never rejects. Worker `onerror` → every
  play on that worker resolves `failed` and the worker is replaced on the next play. `failed` is logged once per reason.
  T1 ships `makeWorker` as an option for tests; the default worker factory is a stub that throws (`play` → null)
  until T2 replaces it. Caps and reduced motion are checked inside each renderer class (a CSS renderer may cap differently).

- [ ] **Step 1: Write failing tests:**
  - factory: `create() with no kind → ThorvgWorkerRenderer`; `create('css') before it is registered → StaticRenderer`;
    `register then create returns the registered class`; `maker throws → StaticRenderer`;
    `fromEnvironment reads ?reactionRenderer=css`; `StaticRenderer.play → null`.
  - ThorVG renderer:
  - `mounts a canvas in host, transfers it, css size × dpr` — `play({width:24,height:24,...})` with `dpr: () => 2` →
    `host` holds one `<canvas>` (style 24×24), worker got `{type:'play', width:48, height:48, dpr:2}` and the transfer
    list holds the OffscreenCanvas; after `ended` the canvas is gone from `host`.
  - `round-robins across 2 workers, started lazily` — 0 workers before first play; 3 plays → workers 0,1,0.
  - `refuses the 41st small play` — 40 handles non-null, 41st null, `stats().refused === 1`.
  - `new big group stops the running big group` — big g1 (2 plays), big g2 → the g1 workers got `stop` for both ids.
  - `reduced motion → null`, `makeWorker throws → null`, `transferControlToOffscreen throws → null`.
  - `ended/failed resolve done`, `worker error fails its plays` (`outcome:'failed'`), `stop() resolves 'stopped'`.
  - `unmount releases the slot` — `stop()` then reply `ended` → `stats().small` back to 0; a late reply for an unknown id is ignored.
- [ ] **Step 2:** `pnpm vitest run tests/component/reaction-renderer-factory.test.ts tests/component/thorvg-worker-renderer.test.ts` → FAIL (modules missing).
- [ ] **Step 3:** Implement renderer.ts, renderer-factory.ts, protocol.ts, thorvg-worker-renderer.ts, renderer-context.tsx.
- [ ] **Step 4:** Same command → PASS; `pnpm typecheck` passes.
- [ ] **Step 5: Commit** `feat(reactions): reaction renderer interface, factory and ThorVG worker renderer`.

### Task 4: Assets import + static icons (wave 1)

**Files:**
- Create: `scripts/import-reaction-assets.mjs`, `src/renderer/features/chat/presentation/reactions/reaction-assets.ts`,
  `src/renderer/features/chat/presentation/components/ReactIcon.tsx`
- Modify: `.gitignore` (add `src/renderer/assets/reactions/`), `FramePicker.tsx` (replace `glyphOf` spans in
  `ReactChip`, `ReactionsDialog`, picker menu and trigger with `<ReactIcon>`), `package.json` (`"assets:reactions": "node scripts/import-reaction-assets.mjs"`)
- Test: `tests/unit/scripts/import-reaction-assets.test.ts`, `tests/component/frame-picker.test.tsx` (extend)

**Interfaces:**
- Produces:
  ```ts
  export type ReactionFile = 'idle.webp' | 'hover.json' | 'center.json' | 'effect.json' | 'activate.json';
  export function reactionAsset(key: string, file: ReactionFile): string | null; // Vite asset URL or null
  export function ReactIcon(props: { reactKey: string; size: number }): JSX.Element; // <img> of idle.webp, glyph fallback; data-react-key
  ```
  `reactionAsset` uses `import.meta.glob('../../../../assets/reactions/*/*', { eager: true, query: '?url', import: 'default' })`
  (adjust the relative path). `ReactIcon` renders `<span data-react-key={key}>` holding the `<img alt="">`, or the
  glyph when the file is missing or the image fires `onError`. Keep `glyphOf` for the fallback.
- Script: `node scripts/import-reaction-assets.mjs [--src <dir>] [--dest <dir>]`, defaults per Global Constraints.
  Copies `idle.webp` from `<src>/<dir>/` and the 4 jsons from `<src>/json/<dir>/`; prints one line per key; a
  missing source file is a warning, not a failure; exits 1 only when `--src` does not exist.

- [ ] **Step 1: Failing tests:** script test runs it on a temp source tree with 2 of the 6 dirs (one missing
  `effect.json`) → dest has `like/{idle.webp,hover.json,center.json,activate.json}`, exit 0, warning names
  `like/effect.json`; component test `missing files return null`: with no assets the chip and menu still show the
  glyphs (existing assertions unchanged) and every icon has `data-react-key`.
- [ ] **Step 2:** `pnpm vitest run tests/unit/scripts/import-reaction-assets.test.ts tests/component/frame-picker.test.tsx` → FAIL.
- [ ] **Step 3:** Implement; run the script once locally for the real assets.
- [ ] **Step 4:** Same tests PASS; `pnpm vitest run tests/component` PASS; `git status` shows no files under `src/renderer/assets/reactions/`.
- [ ] **Step 5: Commit** `feat(reactions): import script for stand-in assets and static react icons`.

### Task 6: Engine `playedRev` / `unplayed` / `markPlayed` (wave 1)

**Files:**
- Modify: `src/chat/application/react-rows.ts`, `frames.ts` (deps, `viewOf`, `commit`, `observeMessage`, `restore`, returned API),
  `frame-store.ts`, `frame-contract.ts` (`ReactsView`, `HarnessStats` comment, `ReactionHarnessClient`),
  `src/shared/domain/chat-domain.ts` (`MessageReacts.playedRev?: number`)
- Test: `tests/unit/reaction/receiver-play-once.test.ts` (style of `reference-receive.test.ts`: stub server + fake scheduler)

**Interfaces:**
- Produces:
  ```ts
  // react-rows.ts
  MessageReacts.playedRev: number            // emptyReacts → 0; cloneReacts copies; mergeStored keeps max(m, stored)
  export function unplayedOf(m: MessageReacts, me: string): { reactKey: string; rev: number } | null;
  // frame-contract.ts
  ReactsView.unplayed: { reactKey: string; rev: number } | null
  ReactionHarnessClient.markPlayed(convId: string, messageSeq: number, rev: number): void
  // frame-store.ts
  FrameStore.markPlayed(convId: string, messageSeq: number, rev: number): boolean   // max; WriteKind gains 'markPlayed'
  // frames.ts
  FrameEngineDeps.needStored?: (convId: string, messageSeq: number) => void
  ```
  `unplayedOf`: among rows with `userId !== me`, `rev > playedRev`, `count > 0`, the one with the newest rev
  (ties: larger count, then smaller key); null if none. Author filtering is the page's job (T8), not the engine's.
  **Race guard:** the engine keeps `known: Set<messageKey>`; `viewOf` returns `unplayed: null` unless the key is in
  `known`. `restore()` adds the key even when `mergeStored` changed nothing (then still `refresh`) and copies
  `stored.playedRev`. `markPlayed` adds the key. When `commit()` or `observeMessage()` changes a message by another
  member and the key is not in `known`, call `d.needStored?.(convId, seq)`. `known` is in-memory state (cleared by
  `reload()`/`crashAndRestart()`). `HarnessStats.playCalls` comment becomes: "Plays started on arrival (live or
  catch-up) for reacts this device did not tap. Must stay 0: a receiver plays only when the pill is seen
  (`ReactsView.unplayed` + `markPlayed`), at most once per unread period."

- [ ] **Step 1: Failing tests** (`me = 'u1'`, other `'u2'`, the test's `needStored` calls `client.restore` with the
  stub store's copy, `playedRev` as stored):
  - `N taps → one unplayed` — 3 `reaction_added` by u2 (revs 5,6,7) → `reactsOf().unplayed` = `{reactKey, rev: 7}`; `stats().playCalls === 0`.
  - `markPlayed clears it` — `markPlayed(c, s, 7)` → `unplayed === null`; store snapshot `playedRev === 7`.
  - `new tap after played → unplayed again` — event rev 8 by u2 → `{rev: 8}`.
  - `my own taps never unplayed` — events by u1 only → null.
  - `catch-up → unplayed` — events fetched in a catch-up page → `{rev}` set, `playCalls === 0`.
  - `history (stored playedRev = reactionRev) → none` — `restore` with `playedRev: 9, reactionRev: 9` → null.
  - `restart after played → none` — `crashAndRestart()`, restore stored copy with `playedRev 7` → null.
  - `stays null until stored playedRev is known` — event by u2 with no `restore` yet → `unplayed === null` and `needStored` called once with `(c, s)`.
  - `clear never plays` — `reactions_cleared` by u2 → no new unplayed.
  - Existing `reference-receive.test.ts` `playCalls: 0` assertions unchanged; the `autoplayOnCatchup` mutant stress still fails it.
- [ ] **Step 2:** `pnpm vitest run tests/unit/reaction/receiver-play-once.test.ts` → FAIL.
- [ ] **Step 3:** Implement per Interfaces.
- [ ] **Step 4:** `set -o pipefail; pnpm test:reaction 2>&1 | tail -30` → PASS; `pnpm typecheck` PASS.
- [ ] **Step 5: Commit** `feat(reactions): engine tracks played revision and exposes unplayed`.

### Task 7: Durable `reaction_played_rev` (wave 1)

**Files:**
- Modify: `src/db/adapters/sqlite/schema.ts` (`SCHEMA_VERSION = 6`, `V6_DDL`), `database.ts` (`insertMessage` gains
  `reaction_played_rev`), `sqlite/reactions.ts` (`messageReacts` returns `playedRev`; `markReactionPlayed`),
  `src/db/runtime.ts` (`dal:markReactionPlayed` route + client side of the same `dal:` call),
  `src/chat/adapters/storage/indexeddb-schema.ts` (`CHAT_DB_VERSION = 4`, `reactionPlayedRev?: number`, v4 upgrade step),
  `indexeddb-store.ts`, `src/chat/application/reaction-storage.ts`, `src/shared/domain/chat-domain.ts`
  (`StoredMessage.reactionRev?: number`, `MessageReacts.playedRev?: number` — coordinate: T6 adds the same field;
  whichever lands second keeps one copy)
- Test: `tests/contract/chat-persistence/reaction-storage.test.ts` (extend; runs against both stores), SQLite migration test next to existing schema tests

**Interfaces:**
- Produces:
  ```ts
  ReactionStorage.markReactionPlayed(convId: number, seq: number, rev: number): Promise<void>  // max(stored, rev); unknown message → no-op
  ReactionStorage.messageReacts(...) → MessageReacts with playedRev
  StoredMessage.reactionRev?: number   // the wire message's reaction_revision; baseline for reaction_played_rev
  ```
- V6 DDL: `ALTER TABLE messages ADD COLUMN reaction_played_rev INTEGER NOT NULL DEFAULT 0; UPDATE messages SET reaction_played_rev = reaction_rev;`
- Insert baseline: `INSERT OR IGNORE ... reaction_played_rev = m.reactionRev ?? 0` — only the first copy sets it.
  IndexedDB: the same on first `put` of a message key only. IDB v4 upgrade walks `messages`, sets `reactionPlayedRev = reactionRev ?? 0`.
- Callers that build `StoredMessage` from a wire message set `reactionRev: Number(m.reaction_revision ?? 0)`; my own sent
  messages leave it unset (0).

- [ ] **Step 1: Failing contract tests** (both stores): `first insert sets playedRev to its reactionRev`;
  `re-insert does not move playedRev`; `markReactionPlayed keeps the max` (7 then 5 → 7); `unknown message is a no-op`;
  `messageReacts returns playedRev`. Migration tests: a v5 SQLite file with `reaction_rev = 4` opens at v6 with
  `reaction_played_rev = 4`; an IDB v3 db with `reactionRev: 4` upgrades to v4 with `reactionPlayedRev: 4`.
- [ ] **Step 2:** `pnpm vitest run tests/contract/chat-persistence/reaction-storage.test.ts tests/unit/db` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same + `pnpm test:reaction` + `pnpm typecheck` PASS.
- [ ] **Step 5: Commit** `feat(storage): reaction_played_rev (SQLite v6, IndexedDB v4)`.

### Task 2: Worker + CSP + Trusted Types (wave 2, after T1)

**Files:**
- Create: `src/renderer/features/chat/adapters/reaction-anim/reaction-lottie.worker.ts`
- Modify: `thorvg-worker-renderer.ts` (default `makeWorker`), `src/renderer/lib/trusted-worker.ts`, `src/main/adapters/security/csp.ts`,
  `package.json` (`@lottiefiles/dotlottie-web` exact `0.82.1`)
- Test: `tests/unit/web/trusted-worker.test.ts` (new or extend), CSP test (find the existing one: `grep -rn buildCsp tests`), `tests/unit/reaction-anim/worker.test.ts`

**Interfaces:**
- Consumes: T1 `WorkerRequest`, `WorkerReply`.
- Worker: `import wasmUrl from '@lottiefiles/dotlottie-web/dist/dotlottie-player.wasm?url'` (check the package's
  exports map for the right specifier); `DotLottie.setWasmUrl(wasmUrl)` once. Per `play`: fetch `src` (cache text per
  src in a `Map`), `new DotLottie({ canvas, data, autoplay: false, loop: false })`, size the canvas to
  `width × height` (already × dpr), then drive frames itself at 60 fps (`setTimeout` ~16.7 ms loop calling `setFrame`
  from elapsed time × the file's frame rate; read the d.ts for exact method names), counting drawn frames. On the last
  frame: loop → restart, else post `ended`. `stop` → destroy + post `ended`. Any throw → `failed { reason }` + destroy.
- `createWorkerUrlFactory`: keep one policy, but its `createScriptURL` accepts an input if it matches **any** URL that
  was passed to the factory so far (a `Set`); still refuses everything else.
- CSP: `script` starts as `["'self'", "'wasm-unsafe-eval'"]`.

- [ ] **Step 1: Failing tests:** trusted-worker `allows a second bundled worker URL` (fake `trustedTypes`; call with
  url A then url B → both returned; `createPolicy` called once; url C passed straight to the policy is refused);
  CSP test: `script-src 'self' 'wasm-unsafe-eval'` in prod, nothing else changed (snapshot the rest);
  worker test (node, mock `DotLottie` and `fetch`): `play` then fake timers 1 s → ~30 `setFrame` calls, `ended` with
  `frames ≈ 30` for a 1 s non-loop file; `same src fetched once`; `DotLottie throws → failed`.
- [ ] **Step 2:** run those files → FAIL.
- [ ] **Step 3:** Implement; `pnpm add @lottiefiles/dotlottie-web@0.82.1 --save-exact`.
- [ ] **Step 4:** tests PASS; `pnpm typecheck`; `pnpm web:build` succeeds and the browser bundle contains `dotlottie-player*.wasm`.
- [ ] **Step 5: Commit** `feat(reactions): ThorVG animation worker, wasm-unsafe-eval, second trusted worker URL`.

### Task 3: `<ReactionLottie>` component (wave 2, after T1 + T4)

**Files:**
- Create: `src/renderer/features/chat/presentation/components/ReactionLottie.tsx`
- Test: `tests/component/reaction-lottie.test.tsx`

**Interfaces:**
- Consumes: T1 `ReactionRenderer`, `useReactionRenderer()`; T4 `reactionAsset`, `ReactIcon`.
- Produces:
  ```tsx
  export type ReactionClip = 'hover' | 'center' | 'big';
  export interface ReactionLottieProps {
    reactKey: string; size: number; clip: ReactionClip | null; // null = static only
    loop?: boolean; onDone?(outcome: 'ended' | 'stopped' | 'failed'): void;
  }
  export function ReactionLottie(p: ReactionLottieProps): JSX.Element;
  ```
  Renderer-agnostic: it takes the renderer from `useReactionRenderer()` and never creates a canvas itself.
  Always renders `<ReactIcon>`; while `clip` is set and a play is running, an absolutely positioned host `<span>`
  sits on top (the renderer mounts its surface inside it) and the icon is `visibility:hidden`. `clip:'big'` plays
  `effect.json` and `activate.json` stacked in one `group` (size `big`); if `effect.json` is missing it plays
  `center.json` at the big size. Missing file or `play() === null` → static, `onDone('failed')`. Clip change or
  unmount → `handle.stop()`. Exceptions never escape (wrap in try/catch, log once).

- [ ] **Step 1: Failing tests** (fake renderer class via `ReactionRendererContext`): `static when clip null`;
  `host shown while playing, hidden on ended`; `missing file → static + onDone failed`; `unmount mid-play calls stop`;
  `big plays effect+activate in one group`; `big falls back to center when effect missing`;
  `renderer.play returns null → static, no throw`; `works with StaticRenderer`.
- [ ] **Step 2–4:** run `pnpm vitest run tests/component/reaction-lottie.test.tsx` FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(reactions): ReactionLottie component`.

### Task 5: Sender UI (wave 3, after T3)

**Files:** Modify `FramePicker.tsx` (`FramePicker` menu, `ReactChip`), `MessageRow.tsx` if the pill play needs a
signal; CSS next to the existing `.chat-frame-*` rules. Test: `tests/component/frame-picker.test.tsx` (extend, fake timers).

**Interfaces:**
- Consumes: T3 `ReactionLottie`.
- `ReactChip` gains `flash?: { reactKey: string; size: 'small' | 'big'; nonce: number }` — plays `center` on that
  key's icon (small) or a ~240 px `big` overlay centred on the pill (portal to `document.body`, positioned from the
  pill's `getBoundingClientRect`). Who sets it: the row keeps `flash` state; `FramePicker` gets
  `onPlayed?(reactKey: string, size: 'small' | 'big')` and the row turns it into `flash` with a new nonce.
- Picker menu item: hover/focus → `<ReactionLottie clip="hover" loop>`; pointerdown starts a 400 ms timer;
  pointerup before it → nothing (the `click` handler does `onTap` + `onPlayed(key,'small')`); timer fires →
  `onTap` + `onPlayed(key,'big')` and sets a "swallow next click" flag; pointerleave/cancel before 400 ms clears the
  timer. Keyboard Enter/Space → normal click.

- [ ] **Step 1: Failing tests:** `hover plays hover clip in loop`; `click → 1 tap + small flash`;
  `hold 400 ms → 1 tap at 400 ms + big flash; release and click after → still 1 tap`; `hold 399 ms then release → 1 tap small`;
  `leave before 400 ms → 0 taps`; `holding 2 s → still 1 tap`; `Enter → 1 tap small`.
- [ ] **Step 2–4:** `pnpm vitest run tests/component/frame-picker.test.tsx tests/component/desktop-reactions.test.tsx` FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(reactions): hover loop, click small, long press big`.

### Task 8: Receiver UI + plumbing (wave 3, after T3, T6, T7)

**Files:**
- Modify: `src/shared/domain/chat-view.ts` (`ChatViewReacts.unplayed?: { reactKey: string; rev: number } | null`;
  `ChatViewAction` gains `{ type: 'markReactionPlayed'; convId: number; seq: number; rev: number }`),
  `src/chat/frames-wiring.ts` (pass `needStored: hydrate`; on null stored, delete the key from `hydrated` so a later
  change asks again; `markPlayed` → engine + durable `markReactionPlayed`), the desktop path (`RowActions` in
  `MessageRow.tsx` → preload/IPC → utilityProcess port → engine; follow `RowActions.react` end to end), the browser path
  (`chat.worker.ts` action handler, `browser-runtime.ts`), the views mapping `ReactsView` → `ChatViewReacts`,
  `FramePicker.tsx` `ReactChip`, new hook `src/renderer/features/chat/presentation/hooks/use-pill-seen.ts`
- Test: `tests/component/desktop-reactions.test.tsx`, a new `tests/component/receiver-play.test.tsx`, wiring unit test next to existing frames-wiring tests

**Interfaces:**
- Consumes: T6 `ReactsView.unplayed`, `engine.markPlayed`, `FrameEngineDeps.needStored`; T7 `markReactionPlayed`; T3 `ReactionLottie`.
- `usePillSeen(ref: RefObject<Element>, enabled: boolean): boolean` — IntersectionObserver threshold 0.5 ∧ the
  conversation-level seen signal from `features/chat/application/conversation.ts:77` (window visible + focused).
- `ReactChip` gets `onUnplayedSeen?(rev: number)`. When `reacts.unplayed && message.sender === viewer` and
  `usePillSeen` is true: play `center` on that key's icon and call `onUnplayedSeen(rev)` **at play start** (also when
  the play is refused/static), so a crash mid-play never replays. `MessageRow` maps it to `RowActions.markReactionPlayed(convId, seq, rev)`.

- [ ] **Step 1: Failing tests:** `plays once when pill visible and window active` (mock IO + seen) → 1 play, 1
  `markReactionPlayed(rev)`; `not visible → no play`; `window inactive → no play`; `not my message → no play`;
  `second view after marking → no play`; `marks played even when the play is refused`; wiring: `needStored triggers
  hydrate; null stored allows a retry`; both runtimes: action reaches `engine.markPlayed` and durable `markReactionPlayed`.
- [ ] **Step 2–4:** FAIL → implement → `pnpm vitest run tests/component tests/unit/reaction` and `pnpm typecheck` PASS.
- [ ] **Step 5: Commit** `feat(reactions): receiver plays once per unread period when the pill is seen`.

### Task 9: Perf e2e (wave 3, after T2 + T3)

**Files:** Create `tests/e2e/reaction/animation-load.spec.ts`; a test-only route or harness hook that mounts 40 small
`center` loops + 1 big play (follow how `animation-baseline.spec.ts` opens the desktop build and injects its page).

- The load page picks its renderer with `ReactionRendererFactory.fromEnvironment()` (`?reactionRenderer=<kind>`), so
  the same spec benchmarks the later CSS renderer; parametrize the spec over the registered kinds (today only
  `thorvg-worker`; `css` is skipped until registered) and print one result line per kind.
- Assert over 5 s: no `longtask` entry > 50 ms (PerformanceObserver), page rAF ≥ 55 fps, and each play's
  `PlayResult` (stop all at 5 s) has `frames / (ms/1000) ≥ 50`. `test.skip` with message
  `"no reaction assets: run pnpm assets:reactions"` when `reactionAsset('like','center.json')` is null.
- [ ] **Step 1:** write the spec. **Step 2:** `rm -rf .vite out .run && pnpm e2e:reaction -- animation-load` (clean build first);
  record numbers. **Step 3:** confirm `animation-baseline.spec.ts`, `dal-ui-thread.spec.ts`, `offline-catchup.spec.ts`
  still assert `playCalls == 0` and pass (reaction/* failures that already fail on origin/main are baseline — report them, don't fix here).
- [ ] **Step 4: Commit** `test(reactions): 40 small + 1 big animation load check`.

---

## Self-review notes

- Spec coverage: 5.1 → T1/T2; 5.2 → T3; 5.3 sizes → T3/T5; 5.4 → T4; 5.5 → T5; 5.6 → T6/T7/T8; 5.7 → T9; CSP/TT → T2.
- Spec 5.6 mentions a `seenPlays` harness stat; the handoff replaced it with asserting on `unplayed` + `markPlayed` (T6).
- Renderers are classes behind `ReactionRenderer`, made by `ReactionRendererFactory` (user, 25 Nov): ThorVG worker is
  the default; a CSS renderer will be added later for benchmarking with one class + one `register` call.
- Type names used across tasks: `ReactionRenderer`, `ThorvgWorkerRenderer`, `ReactionRendererFactory`,
  `StaticRenderer`, `useReactionRenderer`, `PlayRequest`, `PlayResult`, `reactionAsset`, `ReactIcon`,
  `ReactionLottie`, `unplayedOf`, `markPlayed` (engine/store), `markReactionPlayed` (durable/action/RowActions).
