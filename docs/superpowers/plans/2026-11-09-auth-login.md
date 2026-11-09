# Auth Login Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Account-name and password login with 15-minute access tokens and 7-day absolute refresh tokens, in the browser and Electron, backed by a new `chat auth` service; logout kicks live connections; clients fail over across a list of chat servers.

**Architecture:** A new `chat auth` HTTP role (Postgres + Redis) mints the existing HS256 JWT (plus a `sid` claim) and owns `auth_sessions`. The CS keeps verifying tokens at HELLO, additionally tracks each connection's `sid`, closes on `auth:revoked` and at token expiry. The browser's Node bridge and Electron's main process are the only token holders; the TCP client asks them for a token before every connect.

**Tech Stack:** Go 1.26, pgx v5, go-redis v9, `golang.org/x/crypto/argon2` (new); TypeScript, Node bridge, Electron (`safeStorage`, utility-process chat worker), React, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-09-auth-login-design.md`

## Handoff: read this first (cold session)

- Repo root: `chat-onboard/` with `backend/` (Go) and `frontend/` (TS/Electron). Read `CLAUDE.md`, `backend/CLAUDE.md`, `frontend/AGENTS.md` before Task 1.
- Toolchain: `export PATH="$PWD/.tools/bin:$PWD/.tools/go/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"` from the repo root (same as `run.sh`).
- Shell is zsh: quote globs (`grep --include='*.go'`), or zsh errors with "no matches found".
- Symbol lookup: `bash scripts/codegraph.sh query <Name> --limit 5` / `callers` / `callees`, run inside `backend/` or `frontend/`. Run `… status` first and `… sync` if changes are pending.
- Backend tests needing Postgres/Redis: Docker running, `cd backend && docker compose up -d --wait`, then `go test -p 1 ./...`. `internal/testenv` creates and resets its own test database; it never touches the demo database. Backend e2e: `go test -tags e2e -p 1 -count=1 ./e2e/` (database `chat_e2e`).
- Frontend: `cd frontend && pnpm install --frozen-lockfile` once; checks are `pnpm lint`, `pnpm typecheck`, `pnpm test`.
- Branching: PR 1 work happens on `feat/auth-service` (exists, holds the spec and this plan). Each later PR: `git checkout -b <next> <previous>` when the previous PR's tasks are committed. Do not push or open PRs until the Finishing section.
- Patterns to copy: CLI role style from `backend/cmd/chat/token.go` and `core.go`; store style from `backend/internal/store/identity.go`; CS test helpers from `backend/internal/cs/auth_test.go`; `safeStorage` file handling from `frontend/src/main/adapters/db/key-store.ts`.
- Comments: match the surrounding density (backend explains *why* in prose comments above functions; frontend is terse).
- If a step's command fails for an environmental reason (Docker down, port in use), fix the environment, don't change the test.
- When a task is done, all its tests pass and the commit is made, tick its boxes in this file in the same commit.

## Global Constraints

- Access token TTL 15 minutes, capped at the session's `expires_at`. Refresh token 7 days **absolute** from login; rotation never changes `expires_at`.
- Refresh grace window 30 seconds (`rotated_at`); after it, a previous token is reuse → revoke the session.
- Refresh tokens: 32 random bytes, base64url; only `sha256` hex stored.
- Argon2id parameters: memory 19456 KiB, time 2, threads 1, salt 16 bytes, key 32 bytes, PHC string `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>` (raw base64, no padding).
- Login normalization: trim, lowercase, 1–64 chars of `[a-z0-9._-]`. `user_id` = normalized login.
- Rate limit: 5 failed logins per normalized login per 60 s (Redis key `auth:fail:<login>`), 429 with `Retry-After`.
- Error codes (JSON `{"error": "<code>"}`): `invalid_credentials` (401), `session_ended` (401), `device_revoked` (403), `rate_limited` (429), `bad_request` (400).
- Responses carry `access_expires_in` and `session_expires_in` in seconds; clients never compare absolute server times.
- Redis channel `auth:revoked`, payload = session id.
- Defaults: `chat auth` on `127.0.0.1:8100`; `CHAT_SERVER=127.0.0.1:7001,127.0.0.1:7002`; `CHAT_AUTH_URL=http://127.0.0.1:8100`.
- Client refresh threshold: under 60 s of access-token life left.
- Cookie `deskflow_rt`: `HttpOnly; SameSite=Strict; Path=/api; Max-Age=<session_expires_in>`. Cookie `deskflow_device`: `web-<uuid>`, same flags, `Max-Age=31536000`.
- UI copy, exact: "Invalid account name or password" · "Too many attempts, try again in a minute" · "Your session ended, please sign in again" · "Reconnecting…" · "Signed out on this device; the server will expire the session."
- Never write a connection string or password into code, docs or logs; refer to `$CHAT_PG`, `$CHAT_AUTH_SECRET`, `$CHAT_DEMO_PASSWORD`.
- Tests that need Postgres/Redis use `testenv` / the e2e databases, never the demo database.
- After source edits in CLI-only sessions run `bash scripts/codegraph.sh sync` in the touched app.

## Review Focus

1. **Two tabs refreshing the same cookie at once** — one rotation, both stay signed in (Task 9 test `concurrent requests trigger one refresh`).
2. **Bridge or Electron killed between refresh commit and saving the new token** — next start within 30 s succeeds; after 30 s the session is revoked (Task 2 store tests + Task 9 `rebuilds from a token rotated in a lost response`).
3. **Every chat server down, then one comes back** — "Reconnecting…", never signed out; reconnects to whichever returns first (Task 7 test `full pass of failures backs off then reconnects`).
4. **Electron launched after the 7 days passed offline** — stored token discarded without a network call, login form shown (Task 11 test `expired stored session is discarded offline`).
5. **Logout while `chat auth` is down** — local state cleared, notice shown, the user can log in as someone else immediately (Task 9 and Task 11 tests `logout with auth down`).

---

## PR 1 — branch `feat/auth-service` (based on `origin/main`; spec already committed here)

### Task 1: Passwords, login names, `sid` claim

**Files:**
- Create: `backend/internal/auth/password.go`, `backend/internal/auth/password_test.go`
- Modify: `backend/internal/auth/auth.go` (`Claims`), `backend/go.mod`, `backend/go.sum`

**Interfaces:**
- Produces:
  - `func HashPassword(pw string) (string, error)`
  - `func VerifyPassword(encoded, pw string) bool` — constant-time compare (`subtle.ConstantTimeCompare`); false on any parse error.
  - `func DummyVerify(pw string)` — runs one Argon2id derivation against a fixed package-level hash so unknown users cost the same.
  - `func NormalizeLogin(s string) (string, error)` — `ErrBadLogin` on rule violation.
  - `Claims.Sid string \`json:"sid,omitempty"\``
  - `func VerifyForLogout(secret []byte, token string, now time.Time, maxAge time.Duration) (Claims, error)` — every `Verify` check except `exp`; instead `iat` must be within `maxAge` of `now`. Used only by `/auth/logout` so a user can always sign out.

- [ ] **Step 1: Write failing tests** in `password_test.go`:
  - `TestHashVerifyRoundTrip`: `VerifyPassword(HashPassword("s3cret"), "s3cret") == true`, `"wrong"` → false; the hash starts with `$argon2id$v=19$m=19456,t=2,p=1$`.
  - `TestHashesAreSalted`: two hashes of the same password differ.
  - `TestVerifyRejectsGarbage`: `VerifyPassword("not-a-hash", "x") == false`, and a PHC string with `m=1` → false (parameters are read from the string but anything below the constants is refused).
  - `TestNormalizeLogin`: `" Alice "` → `"alice"`; `""`, `"a b"`, 65 chars, `"ALICE@x"` → `ErrBadLogin`.
  - In `auth_test.go`, `TestSidRoundTrip`: `Mint` with `Sid: "s1"` → `Verify` returns `Sid == "s1"`; a token without `sid` still verifies with `Sid == ""`.
  - `TestVerifyForLogout`: a token expired 20 minutes ago with `iat` 35 minutes ago verifies with `maxAge = 7*24h`; with `iat` 8 days ago → `ErrExpired`; a bad signature → `ErrSignature`.
- [ ] **Step 2:** `cd backend && go test ./internal/auth/` → FAIL (undefined).
- [ ] **Step 3:** `go get golang.org/x/crypto@latest`, implement per Global Constraints.
- [ ] **Step 4:** `go test ./internal/auth/` → PASS.
- [ ] **Step 5:** Commit `feat(auth): Argon2id passwords, login names and sid claim`.

### Task 2: Migration and session store

**Files:**
- Modify: `backend/migrations/001_init.sql` (append after `auth_sessions`; update its "nothing writes it yet" comment)
- Create: `backend/internal/store/sessions.go`, `backend/internal/store/sessions_test.go`

**Interfaces:**
- Consumes: `auth.HashPassword`, `auth.NormalizeLogin` (Task 1)
- Produces (all on `*Store`):
  - `CreateUser(ctx, login, display, passwordHash string) error` — `ErrUserExists` on conflict.
  - `UserForLogin(ctx, login string) (LoginUser, error)` — `LoginUser{ID, DisplayName, PasswordHash string; Disabled bool}`; `ErrNoUser`.
  - `DisableUser(ctx, login string) (revokedSessionIDs []string, err error)`
  - `CreateSession(ctx, s NewSession) (Session, error)` — `NewSession{UserID, DeviceID, Platform, RefreshHash string; TTL time.Duration}`; upserts the device (`ON CONFLICT DO NOTHING`), returns `ErrDeviceRevoked` (existing var) for a revoked device, revokes the user+device's other live sessions in the same transaction.
  - `RefreshSession(ctx, presentedHash, newHash string, grace time.Duration) (Session, error)` — implements spec §1.3; `ErrSessionEnded` for cases 3 and 4; for case 3 also returns the revoked id via `*SessionEndedError{SessionID string}` (wraps `ErrSessionEnded`) so the caller can publish the kick.
  - `RevokeSession(ctx, sessionID string) error` — idempotent.
  - `DeleteExpiredSessions(ctx, olderThan time.Duration) (int64, error)`
  - `Session{ID, UserID, DisplayName, DeviceID string; ExpiresAt time.Time}`
- Migration SQL: exactly spec §1.1.

- [ ] **Step 1: Write failing tests** (`testenv.PGURL(t)`):
  - `TestCreateUserAndLookup`: create `alice`, `UserForLogin` returns the hash; second create → `ErrUserExists`.
  - `TestCreateSessionRevokesSameDevice`: two `CreateSession` for alice/`web-1` → exactly one row with `revoked_at IS NULL`; a session for `web-2` is untouched.
  - `TestCreateSessionRevokedDevice`: `RevokeDevice` then `CreateSession` → `ErrDeviceRevoked`.
  - `TestRefreshRotatesKeepsExpiry`: refresh with the current hash → new hash stored, `previous_token_hash` = old, `expires_at` unchanged.
  - `TestRefreshGraceReplay`: refresh A→B, then present A within 30 s → succeeds with C; B is now dead (`ErrSessionEnded`).
  - `TestRefreshReuseRevokes`: refresh A→B, set `rotated_at = now() - 31s`, present A → `*SessionEndedError` with the id; session `revoked_at` set; B now fails.
  - `TestRefreshExpiredAndRevoked`: `expires_at` in the past → `ErrSessionEnded`; revoked → `ErrSessionEnded`; disabled user → `ErrSessionEnded`.
  - `TestDisableUserRevokesAll`: two devices, `DisableUser` returns both ids, both revoked.
  - `TestDeleteExpiredSessions`: one row expired 2 days ago, one live → deletes 1.
- [ ] **Step 2:** `go test -p 1 ./internal/store/ -run 'Session|CreateUser|DisableUser'` → FAIL.
- [ ] **Step 3:** Implement. Refresh uses one transaction with `SELECT … FOR UPDATE` on `refresh_token_hash = $1 OR previous_token_hash = $1`.
- [ ] **Step 4:** Same command → PASS; also `go test -p 1 ./internal/store/` stays green (migration is idempotent).
- [ ] **Step 5:** Commit `feat(store): auth sessions with rotation, grace replay and reuse detection`.

### Task 3: `chat user add | disable | enable`

**Files:**
- Create: `backend/cmd/chat/user.go`, `backend/cmd/chat/user_test.go`
- Modify: `backend/cmd/chat/main.go` (add `case "user"` and usage line)

**Interfaces:**
- Consumes: Task 1, Task 2.
- Produces:
  - `func runUser(ctx context.Context, args []string, stdin io.Reader, out io.Writer) error` — opens the store from `pgURL()` and Redis from `redisClient()`, then calls the helpers below. Tests call the helpers directly with `testenv` resources.
  - `func userAdd(ctx context.Context, st *store.Store, login, display string, stdin io.Reader) error` — reads one line, trims the trailing newline, rejects empty.
  - `func userDisable(ctx context.Context, st *store.Store, rdb *redis.Client, login string) error` — for each revoked id: `SET auth:revoked:<id> 1 EX 960`, then `PUBLISH auth:revoked <id>`. Put this pair in one exported helper `authsvc.Announce(ctx, rdb, sid)` (create `backend/internal/authsvc/announce.go` in this task) so Task 4 reuses it.
  - `func userEnable(ctx context.Context, st *store.Store, login string) error` — needs `(*Store).EnableUser(ctx, login) error` (add to `sessions.go`): clears `disabled_at`, sessions stay revoked.

- [ ] **Step 1: Failing tests:** `TestUserAddReadsStdin` (row exists, hash verifies the stdin password, nothing printed contains the password); `TestUserAddRejectsEmptyPassword`; `TestUserDisablePublishesKicks` (subscribe to `auth:revoked` on `testenv.Redis`, disable → receive both ids, and both `auth:revoked:<id>` keys exist with TTL ≤ 960 s); `TestUserEnable` (disable then enable → `UserForLogin` reports not disabled; old sessions still revoked).
- [ ] **Step 2:** `go test -p 1 ./cmd/chat/ -run User` → FAIL.
- [ ] **Step 3:** Implement following `token.go`'s flag-set style.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(cli): chat user add, disable and enable`.

### Task 4: `chat auth` service

**Files:**
- Create: `backend/internal/authsvc/authsvc.go`, `backend/internal/authsvc/authsvc_test.go`, `backend/cmd/chat/authsvc.go`
- Modify: `backend/cmd/chat/main.go` (`case "auth"`), `backend/internal/contract/proto/messages.go` (add `ChannelAuthRevoked = "auth:revoked"`)

**Interfaces:**
- Consumes: Tasks 1–2; `auth.Mint`; `addOps`, `readyHandler`, `newServer`, `redisClient`, `pgURL`, `authSecret` from `cmd/chat`.
- Produces:
  - `func New(cfg Config) *Service`; `Config{Store *store.Store; Redis *redis.Client; Secret []byte; Now func() time.Time; AccessTTL, SessionTTL, Grace time.Duration}` (zero → 15m, 168h, 30s).
  - `func (s *Service) Handler() http.Handler` — routes `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`.
  - `func (s *Service) Cleanup(ctx context.Context)` — hourly `DeleteExpiredSessions(24h)` until ctx ends.
  - Response JSON `TokenResponse{AccessToken string "access_token"; AccessExpiresIn int "access_expires_in"; RefreshToken string "refresh_token"; SessionExpiresIn int "session_expires_in"; User struct{ID, DisplayName} "user"}`.
  - Logout verifies with `auth.VerifyForLogout(secret, tok, now, SessionTTL)` and needs a non-empty `sid`. Every revocation (logout, reuse) calls `authsvc.Announce` (Task 3).
  - Request body limit 4 KiB; `platform` ∈ `web|electron|cli`.
- Role: `chat auth --listen 127.0.0.1:8100`, exits with an error if `CHAT_AUTH_SECRET` is empty; ops endpoints on the same listener with `pg` and `redis` ready checks.

- [ ] **Step 1: Failing tests** (`httptest` against `New(...)` with `testenv` store and Redis, injectable `Now`):
  - `TestLoginOK`: user created via store; 200, both tokens, `access_expires_in == 900`, `session_expires_in == 604800`; access token verifies with `Sub=alice`, `Dev=web-1`, non-empty `Sid`.
  - `TestLoginWrongPasswordAndUnknownUserSameBody`: both 401 `{"error":"invalid_credentials"}`.
  - `TestLoginRateLimited`: 5 bad attempts → 6th is 429 with `Retry-After` header; a correct password is also 429 inside the window.
  - `TestLoginDisabledUser` → 401 `invalid_credentials`. `TestLoginRevokedDevice` → 403 `device_revoked`.
  - `TestRefreshFlow`: rotate → new refresh token differs; old one within grace works; after `Now += 31s` old one → 401 `session_ended` and a message on `auth:revoked`.
  - `TestAccessTTLCappedAtSession`: at `Now = login + 7d - 5m`, refreshed access `exp` == session expiry.
  - `TestLogoutRevokesAndPublishes`: 204, `auth:revoked` receives the sid, refresh then → 401; second logout → 204.
  - `TestLogoutWithExpiredAccessToken`: `Now += 20m` → still 204.
  - `TestLogoutSetsRevokedKey`: after logout `auth:revoked:<sid>` exists with TTL ≤ 960 s.
  - `TestLoginAfterLogoutNewSession`: log in again on the same device → 200 with a different `sid`.
  - `TestLogoutWithoutSid`: a `chat token`-style token (no `sid`) → 401 `session_ended`.
  - `TestBadRequests`: oversized body, missing fields, bad platform → 400 `bad_request`.
- [ ] **Step 2:** `go test -p 1 ./internal/authsvc/` → FAIL.
- [ ] **Step 3:** Implement; login path: `NormalizeLogin` → rate check → `UserForLogin` (on `ErrNoUser` or disabled → `DummyVerify`) → `VerifyPassword` → on failure `INCR`+`EXPIRE 60` → `CreateSession`.
- [ ] **Step 4:** → PASS; `go vet ./... && go test -p 1 ./internal/... ./cmd/...` green.
- [ ] **Step 5:** Commit `feat(auth): chat auth login, refresh and logout service`.

## PR 2 — branch `feat/auth-cs-enforce` (based on `feat/auth-service`)

### Task 5: CS tracks sessions, kicks and expires them

**Files:**
- Modify: `backend/internal/cs/cs.go`, `backend/internal/cs/session.go`, `backend/internal/contract/proto/messages.go`
- Test: `backend/internal/cs/auth_test.go`

**Interfaces:**
- Produces: proto codes `CodeUnauthenticated = "unauthenticated"`, `CodeSessionRevoked = "session_revoked"`, `CodeTokenExpired = "token_expired"`. `session` gains `sid string` and `expires time.Time`.
- Behaviour:
  - HELLO with auth enabled and a failing token → ERROR `unauthenticated` (was `bad_request`; malformed HELLO stays `bad_request`).
  - `Serve` subscribes to `proto.ChannelAuthRevoked` on the same `PubSub` (it already reads one channel; add the second to the same `Subscribe` call) and, for that payload, enqueues ERROR `session_revoked` then closes every session with that `sid`.
  - Per session, a timer at `exp + auth.Leeway` enqueues ERROR `token_expired` and closes. No timer when auth is off.
  - At HELLO, a token with a `sid` is refused with ERROR `session_revoked` if `EXISTS auth:revoked:<sid>`; if that Redis call errors, refuse with ERROR `retry` (fail closed).

- [ ] **Step 1: Failing tests:** `TestHelloBadTokenIsUnauthenticated`; `TestHelloWithRevokedSidRefused` (set the key, HELLO with a still-valid token → ERROR `session_revoked`); `TestHelloRedisDownFailsClosed` (point the revocation check at a closed Redis client → ERROR `retry`); `TestRevokedSidIsKicked` (two sessions, different sids; publish one → that one gets ERROR `session_revoked` and EOF, the other stays); `TestSessionClosedAtTokenExpiry` (token `exp = now+1s`, expect ERROR `token_expired` within `1s + Leeway + 1s`; use a test-only `Config.Leeway` override set to 0 to keep it fast); `TestTokenWithoutSidStillAccepted`.
- [ ] **Step 2:** `go test -p 1 ./internal/cs/ -run 'Hello|Revoked|Expiry|Sid'` → FAIL.
- [ ] **Step 3:** Implement. The existing re-subscribe `closeAll` already covers a missed kick after a Redis blip.
- [ ] **Step 4:** → PASS; full `go test -p 1 ./internal/cs/` green.
- [ ] **Step 5:** Commit `feat(cs): kick revoked sessions and close at token expiry`.

### Task 6: Backend end-to-end on a real database

**Files:**
- Modify: `backend/e2e/harness_test.go` (cluster can start `auth` on port 18100 with the cluster's secret; helper `addUser(t, login, password)` runs `chat user add` with stdin; helper `login(t, login, device) TokenResponse` over HTTP)
- Create: `backend/e2e/auth_test.go`

**Interfaces:**
- Consumes: Tasks 3–5; harness `newCluster`, `launch`, `waitReady`; e2e database `chat_e2e`.

- [ ] **Step 1: Write the test** `TestLoginChatAndLogout` (build tag `e2e`, like the others):
  1. cluster up with `CHAT_AUTH_SECRET` set and `auth` started; `addUser` alice and bob (passwords generated per test, never logged).
  2. both log in; both HELLO on one CS with their access tokens → HELLO_OK.
  3. alice SENDs to Conversation 1 → ACK; bob receives DELIVER with the same body.
  4. Query `chat_e2e`: one `messages` row with `sender_user='alice'`, matching body; two live `auth_sessions` rows.
  5. Reconnect bob, SYNC from 0 → the message is returned (saved, not just relayed).
  6. bob logs out → bob's socket gets ERROR `session_revoked` then EOF; his refresh → 401; a new HELLO with his old (unexpired) access token → ERROR `session_revoked`; alice's socket stays open.
  - `TestLogoutOneDeviceKeepsOther`: alice logs in as `web-1` and `electron-1`, both HELLO; logout `web-1` → only that socket closes; `electron-1` still sends and gets ACK.
  - `TestDisableKicksEveryDevice`: alice on two devices; `chat user disable alice` → both sockets get `session_revoked`; login → 401 `invalid_credentials`; `chat user enable alice` → login 200.
  - `TestWrongPasswordE2E`: 401 `invalid_credentials`, no `auth_sessions` row added.
- [ ] **Step 2:** Write the harness helpers first (they are not under test), then run `cd backend && go test -tags e2e -p 1 -count=1 -run 'Login|Logout|Disable|WrongPassword' ./e2e/` → expect PASS if Tasks 1–5 are correct; any FAIL is a real bug in Tasks 1–5 to fix there.
- [ ] **Step 3:** Run the whole e2e package once to confirm nothing else broke.
- [ ] **Step 4:** Commit `test(e2e): login, chat on a real database, logout`.

## PR 3 — branch `feat/auth-web` (based on `feat/auth-cs-enforce`)

### Task 7: TCP client: server list, failover, tokens

**Files:**
- Modify: `frontend/src/chat/adapters/server/client-core.ts`, `client.ts`, `frontend/scripts/web/relay.ts` (`chatServerAddress` → `parseServerList(raw: string): ChatAddress[]`)
- Test: `frontend/tests/unit/chat/chat-client.test.ts`, `chat-client-recovery.test.ts`

**Interfaces:**
- Produces:
  - `ClientOptions`: replace `host`/`port` with `servers: ChatAddress[]` (`ChatAddress = { host: string; port: number }`); add `getToken(): Promise<string>`.
  - `ConnState` gains `'signedOut'`.
  - `export function startIndex(device: string, n: number): number` — FNV-1a 32-bit of `device` mod `n`.
  - HELLO payload adds `token`.
  - ERROR `unauthenticated` or `session_revoked` → stop (no reconnect), `onState('signedOut', null)`. ERROR `token_expired` → reconnect immediately on the same server with a fresh `getToken()`. `getToken` rejecting with `AuthError('session_ended')` → `signedOut`; any other rejection → treat as connect failure.
  - Failover: each failure advances to the next index (wrapping); `backoffDelay` applies only after `servers.length` consecutive failures. Successful connect stays put.

- [ ] **Step 1: Failing tests:** `starts at the device hash index`; `fails over to the next server`; `full pass of failures backs off then reconnects` (all fail → one backoff wait → the server that comes back is used; state never `signedOut`); `sends token in HELLO and asks for a fresh one per dial`; `token_expired reconnects without backoff`; `session_revoked stops and reports signedOut`; `getToken session_ended reports signedOut`.
- [ ] **Step 2:** `cd frontend && pnpm vitest run tests/unit/chat/chat-client` → FAIL.
- [ ] **Step 3:** Implement; update every `createChatClient` caller to compile (`session.ts`, Electron runtime) with a temporary `servers: [one]` until Tasks 9/12.
- [ ] **Step 4:** → PASS; `pnpm typecheck` green.
- [ ] **Step 5:** Commit `feat(chat): server list failover and token at HELLO`.

### Task 8: Auth HTTP client and token keeper

**Files:**
- Create: `frontend/src/chat/adapters/auth/auth-client.ts`, `frontend/src/chat/application/token-keeper.ts`
- Test: `frontend/tests/unit/chat/auth-client.test.ts`, `token-keeper.test.ts`

**Interfaces:**
- Produces:
  - `class AuthError extends Error { code: 'invalid_credentials' | 'session_ended' | 'device_revoked' | 'rate_limited' | 'bad_request' | 'unavailable' }` — network errors and 5xx map to `unavailable`.
  - `createAuthClient({ baseUrl, fetch? })` → `{ login(req: { login; password; deviceId; platform }): Promise<TokenSet>; refresh(refreshToken): Promise<TokenSet>; logout(accessToken): Promise<void> }`.
  - `TokenSet = { accessToken; accessExpiresIn; refreshToken; sessionExpiresIn; user: { id; displayName } }` (zod-parsed).
  - `createTokenKeeper({ auth, initial: TokenSet, now?, onRotated(t: TokenSet): void | Promise<void> })` → `{ getToken(): Promise<string>; current(): TokenSet; }` — refreshes when under 60 s left; single-flight; persists via `onRotated` **before** resolving.

- [ ] **Step 1: Failing tests:** error-code mapping for 401/403/429/500/network; `getToken refreshes under 60s`; `concurrent getToken shares one refresh`; `onRotated runs before getToken resolves`; `session_ended propagates`.
- [ ] **Step 2:** `pnpm vitest run tests/unit/chat/auth-client tests/unit/chat/token-keeper` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(chat): auth client and single-flight token keeper`.

### Task 9: Web bridge login, cookies, logout

**Files:**
- Modify: `frontend/scripts/web/actions.ts`, `server.ts`, `session.ts`, `main.ts`, `frontend/src/shared/web-chat.ts` (snapshot gains `notice: string | null` and `user` display name)
- Test: `frontend/tests/unit/scripts/web-server.test.ts`, `web-chat-session.test.ts`

**Interfaces:**
- Consumes: Tasks 7–8.
- Produces:
  - Actions: `{ type: 'login', login, password }` replaces `configure`; `signOut` unchanged.
  - `startWebServer` options: `chatServers: ChatAddress[]`, `authUrl: string`, `createAuth?` (test seam); reads `CHAT_SERVER` / `CHAT_AUTH_URL` in `main.ts` with spec defaults.
  - `createWebChatSession({ user, device, servers, getToken })`.
  - Sessions map keyed by `sha256(refresh token)`; on rotation the entry is re-keyed and the response sets the new cookie.

- [ ] **Step 1: Failing tests** (fake auth client):
  - `login sets both cookies with exact attributes` (assert the full `Set-Cookie` strings from Global Constraints).
  - `wrong password returns invalid_credentials copy`; `rate limited copy`.
  - `request without session but with deskflow_rt rebuilds` (simulates restart).
  - `rebuilds from a token rotated in a lost response` (fake auth honours grace; bridge holds the old cookie value).
  - `concurrent requests trigger one refresh` (two parallel GETs, fake auth counts 1 refresh).
  - `session_ended clears cookies and returns signed-out snapshot with the session-ended copy`.
  - `logout with auth down clears cookies and sets the notice`.
  - `login as another account signs the old one out first` (fake auth sees logout for the old token).
  - `logout in one tab signs out the other tab` (same cookie jar, two clients; after A's signOut, B's next GET returns the signed-out snapshot).
  - `logout is idempotent` (second signOut with no cookie → 200 signed-out snapshot, no auth call).
  - `deskflow_device is reused across logins`.
  - `no request field can choose a server` (a `server` key in the body → 400).
- [ ] **Step 2:** `pnpm vitest run tests/unit/scripts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(web): bridge login with refresh cookie and logout`.

### Task 10: Login form and web UI

**Files:**
- Create: `frontend/src/renderer/features/chat/presentation/components/LoginForm.tsx`
- Modify: `frontend/src/renderer/web/WebChat.tsx`, `frontend/src/renderer/features/chat/application/browser-chat.ts`, `frontend/tests/e2e/web-chat.spec.ts`
- Test: `frontend/tests/component/login-form.test.tsx`

**Interfaces:**
- Produces: `LoginForm({ busy, error, notice, onSubmit(login: string, password: string): void })` — fields "Account name" (`autocomplete="username"`) and "Password" (`type="password"`, `autocomplete="current-password"`), button "Sign in" / "Signing in…", `role="alert"` error line. Uses existing theme tokens only.

- [ ] **Step 1: Failing tests:** component: submits trimmed login and raw password; disabled while busy; renders error and notice. Playwright `web-chat.spec.ts`: no element labelled "Server"; signing in uses account name + password from `DESKFLOW_WEB_E2E_PASSWORD`.
- [ ] **Step 2:** `pnpm vitest run tests/component/login-form` → FAIL.
- [ ] **Step 3:** Implement; remove the server field and the "no passwords" note from `WebChat.tsx`.
- [ ] **Step 4:** → PASS; `pnpm lint && pnpm typecheck && pnpm test` green.
- [ ] **Step 5:** Commit `feat(web): account name and password login form`.

## PR 4 — branch `feat/auth-electron` (based on `feat/auth-web`)

### Task 11: Main-process auth and stored refresh token

**Files:**
- Create: `frontend/src/main/adapters/auth/refresh-store.ts`, `frontend/src/main/application/desktop-auth.ts`
- Test: `frontend/tests/unit/chat/desktop-auth.test.ts`, `refresh-store.test.ts`

**Interfaces:**
- Consumes: Task 8 (`createAuthClient`, `createTokenKeeper`, `AuthError`).
- Produces:
  - `createRefreshStore({ safeStorage, file })` → `{ load(): Promise<StoredSession | null>; save(s: StoredSession): Promise<void>; clear(): Promise<void> }`; `StoredSession = { refreshToken; sessionExpiresAt: number /* local ms */; user: { id; displayName } }`. Encrypted with `safeStorage.encryptString`, written atomically like `key-store.ts`.
  - `createDesktopAuth({ auth, store, deviceId, now? })` → `{ restore(): Promise<{ user } | null>; login(login, password): Promise<{ user }>; logout(): Promise<{ notice: string | null }>; getToken(): Promise<string>; }`.

- [ ] **Step 1: Failing tests:** `restore refreshes a stored session`; `expired stored session is discarded offline` (no fetch call); `restore with auth unavailable keeps the token and returns user` (offline start still opens history); `login saves before resolving`; `logout with auth down` (store cleared, notice copy); `session_ended clears the store`; refresh store round-trip and corrupted file → `null`.
- [ ] **Step 2:** `pnpm vitest run tests/unit/chat/desktop-auth tests/unit/chat/refresh-store` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(desktop): main-process login with safeStorage refresh token`.

### Task 12: Electron IPC, worker token channel, UI

**Files:**
- Modify: `frontend/src/shared/ipc/channels/chat.ts` (`chatLogin`, `chatLogout` replace `chatConfigure`), `frontend/src/preload/preload.ts`, `frontend/src/shared/desktop-api.ts`, `frontend/src/main/adapters/ipc/handlers/chat.ts`, `frontend/src/main/application/chat-session.ts`, `chat-session-ports.ts`, `frontend/src/shared/domain/chat-session-domain.ts` (`ChatTarget` drops `server`; `ChatEndpoint` = `{ user; device; servers: ChatAddress[] }`), `frontend/src/main/compose/chat.ts`, `frontend/src/chat/adapters/port/port-protocol.ts`, `frontend/src/chat/runtime.ts`, `frontend/src/renderer/features/chat/presentation/components/ChatPanel.tsx`, `frontend/tests/e2e/chat.spec.ts`
- Test: existing `tests/unit/chat/chat-session-application.test.ts`, `chat-draft-preload.test.ts`, `chat-port-broker.test.ts`, plus `tests/contract` IPC tests

**Interfaces:**
- Consumes: Task 11, Task 7, Task 10 (`LoginForm`).
- Produces:
  - IPC `chat:login {login, password}` → `{ ok: true } | { ok: false, code: AuthError['code'] }`; `chat:logout` → `{ notice: string | null }`.
  - Port messages: worker → main `{ type: 'tokenRequest', id: number }`; main → worker `{ type: 'token', id, token } | { type: 'tokenError', id, code }`. The worker's `getToken` is a promise over these.
  - Device id `electron-<uuid>` saved in settings on first login (settings migration in `adapters/settings/migrations.ts` drops `server` from stored targets).
  - On startup, `desktopAuth.restore()` before the first `announce()`.

- [ ] **Step 0:** `frontend/tests/e2e/chat.spec.ts` (Electron) logs in with account name + `DESKFLOW_WEB_E2E_PASSWORD` instead of name + server.
- [ ] **Step 1: Failing tests:** session application: `login opens the store for the returned user`; `logout keeps the database files`; `session_ended from worker token request shows login`; preload contract exposes `login`/`logout`, not `configure`; port broker forwards `tokenRequest`/`token`; settings migration drops `server`.
- [ ] **Step 2:** `pnpm vitest run tests/unit/chat tests/contract` → FAIL.
- [ ] **Step 3:** Implement; `ChatPanel` renders `LoginForm`.
- [ ] **Step 4:** → PASS; `pnpm lint && pnpm typecheck && pnpm test` green.
- [ ] **Step 5:** Commit `feat(desktop): login and logout over IPC with worker token channel`.

## PR 5 — branch `feat/auth-devx` (based on `feat/auth-electron`)

### Task 13: Local stack: secrets, auth role, demo users, docs

**Files:**
- Modify: `run.sh`, `backend/scripts/demo.sh`, `README.md`, `.gitignore` (ensure `backend/.env`)

- [ ] **Step 1:** `run.sh up`: if `backend/.env` is missing, write `CHAT_AUTH_SECRET` and `CHAT_DEMO_PASSWORD` from `openssl rand -base64 32` / `openssl rand -base64 12`, `chmod 600`; `set -a; source backend/.env; set +a`. Never echo values.
- [ ] **Step 2:** `demo.sh`: add `auth)` node `args=(auth --listen 127.0.0.1:8100)`; include `8100` in `run.sh` port and readiness checks.
- [ ] **Step 3:** `run.sh`: after readiness, `printf '%s\n' "$CHAT_DEMO_PASSWORD" | chat user add alice --display Alice --password-stdin` (and bob), ignoring "exists"; print `Sign in as alice or bob; the password is CHAT_DEMO_PASSWORD in backend/.env`.
- [ ] **Step 4:** Verify: `./run.sh down; ./run.sh` → `./run.sh status` all ready (including 8100); `git status` does not list `backend/.env`; `grep -F "$CHAT_DEMO_PASSWORD" backend/.run/*.log` prints nothing.
- [ ] **Step 5:** README "Signing in" section and `chat user` commands; replace "sign in as alice with server localhost:7001".
- [ ] **Step 6:** Commit `chore(devx): auth secret bootstrap, auth role and demo users`.

### Task 14: Browser end-to-end on a real database

**Files:**
- Modify: `frontend/scripts/test-live.sh` (`ui`: export a generated `CHAT_AUTH_SECRET`, start `chat auth --listen 127.0.0.1:18100` with readiness, `chat user add` alice/bob with a generated `DESKFLOW_WEB_E2E_PASSWORD`, pass `CHAT_SERVER=127.0.0.1:17001` and `CHAT_AUTH_URL=http://127.0.0.1:18100`)
- Create: `frontend/tests/e2e/web-auth-live.spec.ts`

**Interfaces:**
- Consumes: everything above; database `chat_ui_test`, Redis DB 4 (already the runner's).

- [ ] **Step 1: Write the spec** (skips unless `DESKFLOW_WEB_E2E_PASSWORD` is set):
  1. Context A logs in as alice, context B as bob.
  2. alice sends `e2e-<random>` in Conversation 1; bob's page shows it.
  3. `docker compose exec -T postgres psql -U chat -d chat_ui_test -tAc "SELECT count(*) FROM messages WHERE sender_user='alice' AND body=$$e2e-…$$"` (via `execFileSync`) → `1`.
  4. alice reloads → still signed in, the message is in the history.
  5. alice signs out → login form; bob still online.
  6. Wrong password → "Invalid account name or password".
- [ ] **Step 2:** `bash scripts/test-live.sh up && bash scripts/test-live.sh ui` → the new spec passes alongside the existing ones.
- [ ] **Step 3:** Commit `test(e2e): browser login and chat persisted on a real database`.

### Task 15: Side-by-side demo (Electron + browser)

**Files:**
- Create: `frontend/playwright.demo.config.ts` (headed, `workers: 1`, `use.launchOptions.slowMo: 400`, `timeout: 5 * 60_000`, reporter `list`), `frontend/tests/demo/auth-demo.spec.ts`, `frontend/scripts/demo-auth.sh`
- Modify: `frontend/package.json` (script `"demo:auth": "bash scripts/demo-auth.sh"`), `README.md` (one paragraph)

**Interfaces:**
- Consumes: the `./run.sh` stack (Task 13) and its `backend/.env`; `chat user disable|enable` (Task 3).
- `demo-auth.sh`: checks `./run.sh status` (tells the user to start `./run.sh` in another terminal if not ready), sources `backend/.env`, runs `pnpm web:build` and `electron-forge package` if their outputs are missing, then `pnpm exec playwright test --config playwright.demo.config.ts`. Passes `DEMO_PASSWORD="$CHAT_DEMO_PASSWORD"` and the repo-local `chat` binary path (`backend/bin/chat`) as `DEMO_CHAT_BIN`.
- Window layout: Electron via `_electron.launch` (reuse `launchApp` from `tests/e2e/helpers.ts`), then `electronApp.evaluate(({ BrowserWindow, screen }) => …)` sets the first window to the left half of `screen.getPrimaryDisplay().workArea`. Chromium via `chromium.launch({ headless: false, args: ['--window-position=<half>,0', '--window-size=<half>,<height>'] })` on `http://127.0.0.1:4173`. The half-width comes from the Electron evaluate result.
- Pacing: each scenario step is a `test.step('<n>. <title>', …)` followed by `await page.waitForTimeout(Number(process.env.DEMO_PAUSE_MS ?? 1500))`, so the terminal shows the step list while both windows act.

- [ ] **Step 1: Write `auth-demo.spec.ts`** implementing spec §7 steps 1–8 exactly, each with its assertion:
  1. browser wrong password → text "Invalid account name or password".
  2. PC logs in alice, browser logs in bob → both show the conversation list.
  3. message `demo-<time>-a` PC→browser visible; reply `demo-<time>-b` browser→PC visible.
  4. browser `page.reload()` → still signed in, both messages visible.
  5. browser Sign out → login form visible; PC status still online; PC sends `demo-<time>-c`.
  6. browser logs in bob → `demo-<time>-c` visible.
  7. `execFileSync(DEMO_CHAT_BIN, ['user', 'disable', 'bob'], { env })` → browser shows "Your session ended, please sign in again" within 3 s; bob's login → "Invalid account name or password"; `user enable bob` → login works.
  8. PC Sign out → login form; close and relaunch Electron → login form.
  - `test.afterAll`: always run `chat user enable bob` so a failed run never leaves bob disabled.
- [ ] **Step 2:** With `./run.sh` running: `cd frontend && pnpm demo:auth` → both windows appear side by side, all 8 steps PASS. `DEMO_PAUSE_MS=0 pnpm demo:auth` also passes (it doubles as an e2e check).
- [ ] **Step 3:** Commit `test(demo): side-by-side Electron and browser auth demo`.

### Logout and session test matrix (check before Finishing)

Every row must point at a passing test.

| Case | Test |
|---|---|
| Logout revokes the session; refresh afterwards fails | Task 4 `TestLogoutRevokesAndPublishes` |
| Logout twice | Task 4 `TestLogoutRevokesAndPublishes`, Task 9 `logout is idempotent` |
| Logout with an expired access token | Task 1 `TestVerifyForLogout`, Task 4 `TestLogoutWithExpiredAccessToken` |
| Logout kicks the live connection | Task 5 `TestRevokedSidIsKicked`, Task 6 `TestLoginChatAndLogout` |
| Old access token after logout cannot open a new connection | Task 5 `TestHelloWithRevokedSidRefused`, Task 6 `TestLoginChatAndLogout` |
| Logout on one device leaves the other | Task 6 `TestLogoutOneDeviceKeepsOther`, Task 15 step 5 |
| Logout in one tab signs out the other tabs | Task 9 `logout in one tab signs out the other tab` |
| Logout with auth service down | Task 9, Task 11 `logout with auth down` |
| Log in again after logout | Task 4 `TestLoginAfterLogoutNewSession`, Task 15 step 6 |
| Operator disable kicks every device; enable restores login | Task 3, Task 6 `TestDisableKicksEveryDevice`, Task 15 step 7 |
| Electron logout deletes the stored token | Task 11, Task 15 step 8 |
| Refresh-token reuse ends the session | Task 2 `TestRefreshReuseRevokes`, Task 4 `TestRefreshFlow` |
| Session past 7 days | Task 2 `TestRefreshExpiredAndRevoked`, Task 11 `expired stored session is discarded offline` |
| Revocation check when Redis is down | Task 5 `TestHelloRedisDownFailsClosed` |

### Finishing

- [ ] Run `gh pr list --head <branch>` for all five branches and report what exists.
- [ ] Push each branch and open one stacked draft PR per branch (use the `stacked-prs` skill), each based on the previous one.
