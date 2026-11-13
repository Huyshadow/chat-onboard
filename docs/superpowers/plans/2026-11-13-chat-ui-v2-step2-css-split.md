# Chat UI v2 Step 2: CSS Split + ZaUI Tokens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split the 1,572-line `chat.css` into one stylesheet per area next to its component, and give `theme.css` the ZaUI token vocabulary the canvas uses, with no visual change.

**Architecture:** Task 2 moves rule blocks verbatim into per-area files (a pure permutation, proved by a rule-multiset check). Task 3 renames tokens in one mechanical pass, keeping every value, so the canvas values can be dropped in by step 3 by editing `theme.css` alone. A pixel-snapshot spec (scratch, never committed) built at the unchanged HEAD is the "before" for both tasks.

**Tech Stack:** Plain CSS (`@import` through Vite), postcss (already in `node_modules`) for the checks, Playwright `toHaveScreenshot`, vitest.

**Spec:** `docs/superpowers/specs/2026-11-13-chat-ui-v2-design.md` (Step 2 section), `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md` (facts for step 2).

## Open calls for the owner: answered 2026-11-13

The owner accepted the **recommended** answer to all three (values kept, imports from `styles.css`, no alias block). The alternatives are kept below for the record.

1. **Token values.** The design says "no visual change" *and* "values copied from the canvas's `tokens.css`". They conflict: `--surface` is `#e9eff8` today and white in ZaUI; `--selected` is a tint today and the blue mark colour in ZaUI; `--danger`, `--border`, `--radius-sm/lg`, the brand blue and the greys all differ. **Recommended: keep today's values under the ZaUI names; step 3 flips to the canvas values in `theme.css` alone.** Alternative: take the canvas values now (a visible colour change in step 2; Task 3's pixel gate becomes a by-eye review and step 3 is layout only).
2. **Where the split files are imported.** The design says "imported by the component". **Recommended: import all of them from `styles.css` in one explicit order**, because two entry points load the CSS and the cascade between equal-specificity rules would otherwise depend on the module-graph order. Alternative: each component imports its own file (Task 2 step 3 and the README text change).
3. **Old-name aliases.** The design keeps old names as aliases until the end of step 3. Task 3 rewrites every consumer, nothing reads an alias afterwards, and `--surface`/`--selected` cannot be aliases (the names are reused). **Recommended: no alias block.** Alternative: keep one for the non-colliding old names, deleted in step 3.

## Global Constraints

- No visual change: Task 2 and Task 3 each end with the pixel snapshots passing (`maxDiffPixels: 30`) and, if one fails, a by-eye look at the diff image before deciding.
- Class names, `data-*` attributes and the `chat-message` test id stay as they are (handoff list). No TSX change is expected (CSS is imported only from `styles.css`); if one turns out to be needed, stop and report.
- Do not touch `backend/internal/core/adapters/{postgres,redis}`, `backend/internal/cs/adapters/redis`, `backend/migrations`.
- `--background` (old `--bg`) must keep equal to `WINDOW_BACKGROUND` in `src/main/adapters/shell/theme.ts` (`#ffffff` light, `#14161b` dark) or the window flashes on load.
- `styles.css` import order keeps theme first; layout variables (`--list-width`, `--header-height`) are overridden in `shell.css`, so it must come after `theme.css`.
- The app loads no web font: keep `--font` and the system stack (do not import Roboto).
- Scratch files never get staged: always `git add` explicit paths. Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Run `rm -rf .vite out .run test-results` in `frontend/` before every `pnpm e2e`. Baseline: **37 passed, 6 failed (`tests/e2e/reaction/*`, expected), 10 skipped**.
- Work only in this worktree; commands run from `frontend/` unless a path says otherwise.

## Review Focus

1. **Equal-specificity rules that changed source order across files** (a base rule in `shared.css` vs an override in a later file; a media rule now ahead of a later area's base rule) → the pixel snapshots in Task 2 (wide, 1024, 700, 390, login, dialog).
2. **A stray old `--surface` / `--selected`**, which still resolves but now means a different colour → per-name rename counts must match the "before" usage counts, and the snapshots must not move (Task 3).
3. **Dark defined twice** (`@media (prefers-color-scheme: dark)` and `:root[data-theme='dark']`): a rename that hits one copy only → snapshots in dark-by-media and dark-by-attribute, both against the same "before" (Task 3).
4. **Window flash**: `--background` drifting from `WINDOW_BACKGROUND` → a unit test pins them (Task 3).
5. **Narrow and small screens**: pane switch below 760px, the web list stacking, the New chat sheet below 560px, the login hero hidden at 900px → desktop at 700px (list pane, then thread pane), web at 390px, dialog at 500px, login at 700px (Task 2).

## File structure

All paths under `frontend/src/renderer/`. `chat.css` is deleted; `styles.css` imports, in this order:

| # | File | Holds | Old `chat.css` lines |
|---|---|---|---|
| 0 | `app/theme.css` | tokens + globals (unchanged except Task 3) | — |
| 1 | `features/chat/presentation/components/shared.css` | `.chat-meta`, `.chat-avatar` + `[data-hue]` vars + the avatar tint rule, `.chat-link`, `.platform-tag` | 417-420, 630-654, 671-685, 1444-1463 |
| 2 | `.../components/shell.css` | `.chat` grid, account header, rail button, theme menu, banner, `.chat-layout`, pane switching, web list stacking, `--list-width`/`--header-height` overrides | 1-40, 42-213, 217-221; media: 998-1002, 1013-1047, 1085-1093, 1147-1157, and `:root{--header-height}` 1039-1041 |
| 3 | `.../components/rail.css` | list nav, search, rows, unread | 222-416; media: 1049-1082 |
| 4 | `.../components/thread/thread.css` | pick pane, header, back, messages, bubble, sender, body, actions | 422-450, 452-629, 655-670; media: 1094-1134; reduced-motion: 1440-1441 |
| 5 | `.../components/attachment.css` | attachments | 687-766 |
| 6 | `.../components/thread/composer.css` | dock, composer, hint | 768-844; media: 1135-1140 |
| 7 | `.../components/new-chat.css` | dialog, chips (with its 559px sheet) | 1159-1370 |
| 8 | `.../components/loading.css` | spinner, skeleton | 1372-1435; reduced-motion: 1437-1439 |
| 9 | `.../components/login.css` | split login | 846-994; media: 1004-1008, 1141-1143 |
| 10 | `web/tab-notice.css` | other-tab card (beside `web/TabNotice.tsx`) | 1465-1532 |
| 11 | `.../components/presence.css` | presence dot and label | 1534-1572 |

Rules that span areas stay whole in the file of the first selector (the avatar tint rule at 649-654 is in `shared.css`; the pane-switch rule at 1089-1093 is in `shell.css`). Every media block moved keeps its exact query; the 760px block becomes one `@media (max-width: 760px)` per file, the reduced-motion block one per file.

---

### Task 1: Baseline and scratch tools (nothing committed)

**Files (all untracked):**
- Create: `$SCRATCH/chat.before.css`, `$SCRATCH/theme.before.css` (copies of the files at HEAD)
- Create: `$SCRATCH/css-rules.mjs`, `$SCRATCH/css-tokens.mjs`
- Create: `tests/e2e/zz-css-shots.spec.ts` (+ generated `tests/e2e/zz-css-shots.spec.ts-snapshots/`)
- Modify: `$(git rev-parse --git-path info/exclude)` to list the spec and its snapshots, so `git status` stays clean

**Interfaces:**
- Produces: `node $SCRATCH/css-rules.mjs <old.css> <new files…>` → exit 0 iff the flattened rule multisets are equal, else prints the missing/extra rules and exits 1. `node $SCRATCH/css-tokens.mjs <theme.before.css> <theme.css> <rename-map.json>` → exit 0 iff, for each old name in each of the three definition blocks, the resolved value of the old name equals that of its new name (Task 3). Playwright spec `zz-css-shots` that passes at HEAD once baselines exist.
- `$SCRATCH` is the session scratchpad directory.

- [ ] **Step 1: Install and record the baseline**

Run: `pnpm install --frozen-lockfile && rm -rf .vite out .run test-results && pnpm typecheck && pnpm lint && pnpm test`
Expected: all pass. Then `pnpm e2e`; expected **37 passed, 6 failed (reaction/*), 10 skipped**. Any other number: stop and report.

- [ ] **Step 2: Copy the files** `chat.css` and `theme.css` to `$SCRATCH/*.before.css`.

- [ ] **Step 3: Write `css-rules.mjs`** with postcss: walk every rule, produce the key `<at-rule chain>|<selector list, whitespace-normalised>|<declarations, comments dropped, in order>`, compare the multisets of the old file and the concatenated new files. Run it on `chat.css` vs `chat.css`; expected exit 0. Run it against `chat.css` with one declaration edited in a temp copy; expected exit 1 naming that rule.

- [ ] **Step 4: Write the snapshot spec** `tests/e2e/zz-css-shots.spec.ts`, reusing `fakeServer`, `startWebServer`, `webOptions`, `signInWeb`, `launchApp`, `signInDesktop` as `chat-layout.spec.ts` does. Each shot uses `await expect(page).toHaveScreenshot('<name>.png', { maxDiffPixels: 30, animations: 'disabled', caret: 'hide', mask: [page.locator('.chat-header-device')] })`. Shots, each taken in three colour modes (`light`; `dark-media` via `page.emulateMedia({ colorScheme: 'dark' })`; `dark-attr` via `document.documentElement.dataset.theme = 'dark'` with media reset to light):
  - web signed out at 1280×800, 700×800, 390×844 (login: split, hero hidden, stacked);
  - web signed in, conversation 1 open, at 1280×900, 1000×800 (list 272px), 390×844;
  - web at 1280×900 with the New chat dialog open (`.chat-new`), and at 500×800 (sheet);
  - desktop at 700×800 via `app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(700, 800))`: list pane, then after opening conversation 1 the thread pane.

- [ ] **Step 5: Create the baselines at unchanged HEAD**

Run: `rm -rf .vite out .run && pnpm web:build && pnpm exec electron-forge package && pnpm exec playwright test zz-css-shots --update-snapshots` then again without `--update-snapshots`.
Expected: second run all pass (if a shot is flaky at 30 px, mask the moving element, do not raise the tolerance above 100).

- [ ] **Step 6: Exclude the scratch files** by appending their paths to `info/exclude`; `git status --short` must show nothing new. (No commit.)

---

### Task 2: Split `chat.css` per area

**Files:**
- Create: the eleven CSS files in the table above
- Delete: `src/renderer/features/chat/presentation/chat.css`
- Modify: `src/renderer/styles.css`, `src/renderer/README.md` (lines 20-21 and the folder table row for `components/`), `README.md` (lines 68-69), `docs/architecture.md:98`

**Interfaces:**
- Consumes: Task 1's `css-rules.mjs`, `zz-css-shots`.
- Produces: the file layout above; `styles.css` is the only importer (open call 2). Task 3 renames tokens inside these files.

- [ ] **Step 1: Create each file** by moving the listed line ranges of `chat.css` verbatim (comments included, original order within a file), with a one-line header comment saying which component draws it. Wrap moved media rules as described under *File structure*.

- [ ] **Step 2: Delete `chat.css`; set `styles.css`** to import `./app/theme.css` then the files in the table's order (1 → 11), one `@import` per line, each path relative to `styles.css`.

- [ ] **Step 3: Prove the permutation**

Run: `node $SCRATCH/css-rules.mjs $SCRATCH/chat.before.css <the eleven files>`
Expected: exit 0 (every rule appears exactly once).

- [ ] **Step 4: Prove nothing moved visually**

Run: `rm -rf .vite out .run && pnpm web:build && pnpm exec electron-forge package && pnpm exec playwright test zz-css-shots`
Expected: all pass. A failure: open the diff image, find the rule whose source order changed (Review Focus 1), fix by moving it, and re-run; do not loosen the tolerance.

- [ ] **Step 5: Update the docs** named above: the CSS is now `styles.css` → `theme.css` → per-area files under `components/` (one sentence listing them) and "keep a visual change in the file of the area it changes".

- [ ] **Step 6: Typecheck and unit tests**: `pnpm typecheck && pnpm lint && pnpm test`; expected pass.

- [ ] **Step 7: Commit**

```bash
git add src/renderer/styles.css src/renderer/features/chat/presentation src/renderer/web/tab-notice.css src/renderer/README.md README.md docs/architecture.md
git commit -m "refactor(web): split chat.css into one stylesheet per area"
```

---

### Task 3: ZaUI token names

**Files:**
- Modify: `src/renderer/app/theme.css` (all three definition blocks: `:root`, `@media (prefers-color-scheme: dark)`, `:root[data-theme='dark']`, plus the rules below them), every CSS file from Task 2, `src/main/adapters/shell/theme.ts` (comment), `src/renderer/README.md`
- Create: `tests/unit/theme-window-background.test.ts`
- Create (untracked): `$SCRATCH/rename-map.json`, `$SCRATCH/rename.mjs`

**Interfaces:**
- Consumes: Task 2's files; `css-tokens.mjs`; `WINDOW_BACKGROUND` from `src/main/adapters/shell/theme.ts`.
- Produces: the token names below. Values are unchanged (open call 1). Names not in the table keep their current name (they have no ZaUI role: `--bg-subtle`, `--surface-hover`, `--border-strong`, `--accent-*` except `--accent`/`--accent-fg`, `--danger*`, `--success`, `--warning`, `--online*`, `--offline`, `--bubble-*`, `--hue-*`, `--tag-*`, `--pressed-*`, `--result-tag-*`, `--info-line`, `--raised-line`, `--input`, `--icon`, `--ghost`, `--pill`, `--label`, `--mark-*`, `--scrim`, `--font*`, `--text-xs…xl`, `--space-1…6`, `--radius-*`, `--ease`, `--fast`, layout variables). `--radius-*` collide with ZaUI by name but keep today's 6/12/18 px until step 3.

Rename map (old → new). Where a new name is another row's old name, rename through a temporary name in two passes (`--surface` → `--zz-tmp-1` first):

| Old | New | Why |
|---|---|---|
| `--bg` | `--background` | the page/thread ground; must equal `WINDOW_BACKGROUND` |
| `--surface-raised` | `--surface` | cards, popovers, dialog, buttons |
| `--surface` | `--surface-pressed` | neutral fill under hover/held rows, search, avatars, skeleton |
| `--selected` | `--surface-selected` | the tinted ground of the chosen row |
| `--fg` | `--text-primary` | |
| `--muted` | `--text-secondary` | value kept; ZaUI's own secondary is lighter, step 3 resets it |
| `--subtle` | `--text-tertiary` | same note |
| `--accent` | `--brand` | |
| `--accent-fg` | `--text-on-color` | |
| `--focus` | `--border-selected` | ZaUI's focus ring |
| `--shadow-sm` | `--shadow-card` | |
| `--shadow-md` | `--shadow-popover` | |
| *(new)* `--link` | — | same literal value as `--accent-subtle-fg` in each block; used only by `a { color }` and `.chat-link:hover`, which stop using `--accent-subtle-fg` |
| *(new)* `--divider` | — | same literal value as `--border` in each block; used only by the structural hairlines: `.chat-header`, `.chat-banner`, `.chat-layout > nav`, `.chat-thread-header`, `.chat-login-hero`, `.chat-dialog-foot`, and the nav's bottom border in the web-stacking media rule |

- [ ] **Step 1: Write the failing test** `tests/unit/theme-window-background.test.ts`: read `src/renderer/app/theme.css`, extract `--background` from the `:root` block and from the `:root[data-theme='dark']` block, and assert `expect(light).toBe(WINDOW_BACKGROUND.light)` and `expect(dark).toBe(WINDOW_BACKGROUND.dark)`.

- [ ] **Step 2: Run it to see it fail**

Run: `pnpm exec vitest run tests/unit/theme-window-background.test.ts`
Expected: FAIL (`--background` is not defined yet).

- [ ] **Step 3: Write `rename-map.json` and `rename.mjs`**: apply the table to `var(--old)` uses and `--old:` definitions in `theme.css` and the eleven files, whole-token matches only (`--surface` must not match `--surface-hover`), temp-name pass first, and print per-name counts of replacements. Save the counts of `--surface`, `--selected`, `--bg` uses from the `.before.css` files first: they are the expected counts for `--surface-pressed`, `--surface-selected`, `--background`.

- [ ] **Step 4: Run it, then add `--link` and `--divider`** by hand to the three blocks of `theme.css`, and switch only the uses listed in the table.

- [ ] **Step 5: Run the checks**

Run: `node $SCRATCH/css-tokens.mjs $SCRATCH/theme.before.css src/renderer/app/theme.css $SCRATCH/rename-map.json && pnpm exec vitest run tests/unit/theme-window-background.test.ts`
Expected: exit 0 and PASS; the per-name counts from Step 3 equal the before counts. `grep -rn "var(--bg)\|var(--fg)\|var(--muted)\|var(--subtle)\|var(--accent)\|var(--accent-fg)\|var(--focus)\|var(--shadow-sm)\|var(--shadow-md)\|var(--surface-raised)" src/renderer` returns nothing.

- [ ] **Step 6: Prove nothing moved visually**: clean build, then `pnpm exec playwright test zz-css-shots`. Expected all pass in all three colour modes.

- [ ] **Step 7: Update comments**: the header comment in `theme.css` and the one in `src/main/adapters/shell/theme.ts` now name `--background`; add to `src/renderer/README.md` a short "Tokens" paragraph (names are ZaUI's; values are still the pre-canvas ones until step 3; `--bg-subtle`, `--accent-*` etc. are app-specific).

- [ ] **Step 8: Typecheck, lint, unit tests**: `pnpm typecheck && pnpm lint && pnpm test`; expected pass.

- [ ] **Step 9: Commit**

```bash
git add src/renderer src/main/adapters/shell/theme.ts tests/unit/theme-window-background.test.ts
git commit -m "refactor(web): name theme tokens after ZaUI, values unchanged"
```

---

### Task 4: Final gate and handoff

**Files:**
- Delete (untracked): `tests/e2e/zz-css-shots.spec.ts`, `tests/e2e/zz-css-shots.spec.ts-snapshots/`
- Modify: `docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md`

- [ ] **Step 1: Full e2e on a clean build**: delete the scratch spec and its snapshots, then `rm -rf .vite out .run test-results && pnpm typecheck && pnpm lint && pnpm test && pnpm e2e`. Expected: **37 passed, 6 failed (reaction/*), 10 skipped**, the same as Task 1.

- [ ] **Step 2: Update the handoff**: row 2 of the table → "Built, reviewed, draft PR #<n>" (filled after the PR exists); a "Step 2 result" section (the file list, the rename table's headline, the three calls and the owner's answers, what step 3 must flip: `--background`, `--surface`, `--text-*`, `--brand`, `--radius-*`, shadows, from the canvas's `tokens.css`); "Facts for step 3": `theme.css` still has unused desktop-shell rules (`.app-sidebar`, `.card*`, `.settings-panel`, `.segmented`, `.page-header`: no TSX uses them) that step 3 may delete.

- [ ] **Step 3: Commit**: `git add docs/superpowers/specs/2026-11-13-chat-ui-v2-handoff.md && git commit -m "docs(chat-ui-v2): handoff after step 2"`

### Hand-off to review and PR (not a code task)

Native method: one fresh reviewer on the whole branch (`git diff refactor/shared-thread...HEAD`), told Review Focus 1-5 above. Then `gh pr list --head refactor/chat-css-split --state all`, tell the owner what exists, push, and open a **draft** PR with base `refactor/shared-thread` and "Depends on #154" in the body (stacked-prs skill; PR body ends with the Claude Code attribution line).
