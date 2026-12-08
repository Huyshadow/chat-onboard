# Reactions dialog showed the wrong "You" count, and the packaged desktop app lost the keychain: two fixes (3 Dec 2026)

Notion: https://app.notion.com/p/42bc53c1d44c815eb563c88e21d70f09

## Short version

1. **Wrong "You" row in the Reactions dialog.** The server told each device *which* emojis I reacted with, not *how many times*. The device saved each of my reactions as ×1, and my extra taps were counted under "Others". Fix: the server also sends `mine_counts`, and the device stores the real number. Commit `e57f87f4` on `react-pull/7-okr-harness` (PR #239).
2. **"Chat needs the system keychain…" on the packaged desktop app.** The packaged app's code signature was broken, and macOS silently refuses keychain access to an invalidly signed app. Fix: re-sign ad-hoc after every `pnpm package`.

## 1. Wrong "You" count

- Seen: alice taps 👍 ×3, bob ×2. The dialog said *You ×1, Others ×4* instead of *You ×3, Others ×2*.
- Not the backend, not a missing DB column: `mine` was correct per caller, and the local layout was fine.
- Cause: REACT_ACK_BATCH and `POST /reacts/pull` carried `counts` + `mine` (names only). `storedRowsOf` (`frontend/src/shared/domain/react-state.ts`) wrote my row as `count: 1`; the dialog shows total − mine as "Others".
- Fix: `mine_counts` filled in `frames_apply.go` (`stateOf`) and `react_pull.go`, carried in `proto/frames.go` and `proto/reacts.go`, decoded in `protocol.ts` and `react-pull-api.ts`, stored by `storedRowsOf`.
- Checks: `go build ./...`, `go test` on domain/reaction and http/chat, `vitest` on react-state, `tsc --noEmit`, all pass. Not run: the Postgres integration tests and the live two-user check.
- Cache: a device only replaces reactions on a newer `rev`, so old ×1 rows stay until cleared (desktop `chat/` folder under `~/Library/Application Support/Chat Learning`; web: Clear site data).

## 2. Keychain not available (packaged app)

- Seen: on every launch, no macOS prompt; log `db.keystore_unavailable` with no reason.
- Wrong first theory: a stale keychain item. Deleting it changed nothing.
- Cause: no Apple signing identity, so Forge doesn't sign; rewriting `Info.plist` (bundle id `sg.simpleai.chatlearning` from `forge.config.ts`) breaks Electron's signature (`codesign --verify`: "plist or signature have been modified"). Plain Electron in dev mode has a valid signature, so dev runs worked.
- Fix after each package:

```bash
APP="frontend/out/Chat Learning-darwin-arm64/Chat Learning.app"
osascript -e 'quit app "Chat Learning"'
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP" && echo "signature valid"
open "$APP"
```

- Permanent options (not done): ad-hoc sign in `forge.config.ts` when no Apple identity is set; or a real certificate + `APPLE_SIGN_IDENTITY` (`release.config.ts` already supports it).

## Side notes

- App data folder: 111 MB, of which about 95 MB is Electron's own caches (`Cache`, `Code Cache`). Our data was 14 MB across 30 local DBs; every desktop sign-in creates a new device folder that is never removed.
- Custom Lottie reacts: cores read `.run/media` from the folder they run in. When running the demo from a worktree, copy `backend/.run/media` across from the main checkout.
