# Auth login — design

Date: 2026-11-09. Status: approved in brainstorming, pending written-spec review.

Part 1 of the frontend wiring work. Later specs, in order: conversations (create, user search,
groups, delete), main chat UI redesign, then local tooling (pgAdmin 4, 1000 seeded users).

## Goal

Replace the name-plus-server sign-in with account name and password, in both the browser and
Electron, backed by a real login service that writes `auth_sessions`. Add logout. Remove the
server field from every UI.

## Decisions

- Login only. Users are created by CLI (`chat user add`); there is no signup endpoint or form.
- Both clients: the browser (via the Node web bridge) and Electron.
- Access token: the existing HS256 JWT, 15 minutes, now with a `sid` (session id) claim.
- Refresh token: 7 days, **absolute** from login; rotated on every refresh, with reuse detection.
- A new `chat auth` HTTP service owns login. The CS keeps verifying the access token statelessly
  at HELLO; the core keeps trusting only signed CS calls.
- Logout revokes the session and kicks open connections at once (Redis pub/sub), with token
  expiry as the backstop.

Out of scope: signup, password change, password reset, MFA, conversations, UI redesign beyond
the login form, pgAdmin, seeding 1000 users.

## 1. Backend: `chat auth` service

### Users CLI

- `chat user add <login> --display <name> --password-stdin`: normalizes the login (trim,
  lowercase) into `users.login_name_norm`, hashes the password with Argon2id
  (`golang.org/x/crypto/argon2`, new dependency), stores the PHC-style string in
  `password_hash`. Password comes from stdin so it is never in `ps` or shell history. Fails if
  the login exists. `user_id` = the normalized login.
- `chat user disable <login>`: sets `disabled_at`, revokes all the user's live sessions and
  publishes a kick for each (see §1.4).

### Service

`chat auth --listen 127.0.0.1:8100`. Needs `CHAT_PG`, `CHAT_REDIS`, `CHAT_AUTH_SECRET`; refuses
to start without the secret. Exposes `/healthz` and `/readyz` like the other roles.

| Endpoint | Request | Behaviour |
|---|---|---|
| `POST /auth/login` | `{login, password, device_id, platform}` | Normalize login. Verify password in constant time; an unknown or disabled user runs a dummy Argon2id verify so timing does not reveal existence. Upsert `devices (user_id, device_id, platform)` with `ON CONFLICT DO NOTHING`; refuse a device with `revoked_at` set. In one transaction: revoke every other live session for `(user_id, device_id)`, insert a new `auth_sessions` row with `expires_at = now() + 7d`. |
| `POST /auth/refresh` | `{refresh_token}` | See §1.3. |
| `POST /auth/logout` | `Authorization: Bearer <access>` | Verify the access token (an expired one within 7 days is accepted for logout only, so a user can always sign out). Set `revoked_at` on its `sid`, publish the kick. Idempotent: an already revoked session returns 204. |

Login and refresh return:

```json
{ "access_token": "…", "access_expires_in": 900,
  "refresh_token": "…", "session_expires_in": 604800,
  "user": { "id": "alice", "display_name": "Alice" } }
```

Durations are relative seconds; clients schedule from their own clock (no absolute-time
comparison across machines).

Refresh tokens are 32 random bytes, base64url. Only `sha256(token)` is stored.

### 1.1 Migration

Added to `backend/migrations` (idempotent, like `001_init.sql`):

```sql
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS previous_token_hash text;
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS rotated_at timestamptz;
CREATE INDEX IF NOT EXISTS auth_sessions_previous ON auth_sessions (previous_token_hash)
    WHERE previous_token_hash IS NOT NULL;
```

The comment above `auth_sessions` ("nothing writes it yet") is updated.

### 1.2 Token claims

`auth.Claims` gains `Sid string \`json:"sid"\`` (optional, `omitempty`). `Verify` is unchanged.
Tokens minted by `chat auth` always carry `sid`. `chat token` (the old stand-in, used by backend
tests and demos) keeps minting without one; the CS accepts such tokens, but they cannot be
kicked and only end at `exp`. Both clients only ever hold `chat auth` tokens.

### 1.3 Refresh and reuse detection

Within one transaction, `SELECT … FOR UPDATE` on the session matching the presented hash:

1. Matches `refresh_token_hash`, session live (`revoked_at IS NULL`, `expires_at > now()`, user
   not disabled): rotate. `previous_token_hash = refresh_token_hash`,
   `refresh_token_hash = new`, `rotated_at = now()`. `expires_at` is **not** changed.
2. Matches `previous_token_hash` and `now() - rotated_at <= 30s`: grace replay (the client lost
   the previous response). Rotate again from the current token; `previous_token_hash` stays the
   token the client presented. The token issued in the lost response becomes dead.
3. Matches `previous_token_hash` after the grace window: reuse. Revoke the session, publish the
   kick, return 401.
4. No match, expired or revoked: 401.

The access token's `exp` is `min(now + 15m, session expires_at)`.

### 1.4 Logout kick

The auth service publishes the session id on Redis channel `auth:revoked`. Every CS subscribes
and closes each connection whose HELLO token carried that `sid`. The pub/sub message is not
durable; §5 covers the backstop.

Revocation also writes `SET auth:revoked:<sid> 1 EX 960` (access TTL plus a minute). At HELLO
the CS refuses a token whose `sid` has that key, so an access token copied before logout cannot
open a new connection in its remaining minutes. If Redis cannot answer, the HELLO is refused
(fail closed); the client treats that as a connect failure and retries.

`chat user enable <login>` clears `disabled_at` (an operator undo for `disable`; sessions it
revoked stay revoked).

### 1.5 Errors

- 400: malformed body.
- 401 `invalid_credentials`: wrong login or password (one message, never says which).
- 401 `session_ended`: refresh or logout on an expired, revoked or reused session.
- 403 `device_revoked`.
- 429 `rate_limited` with `Retry-After`: more than 5 failed logins for one login name in a
  minute (Redis counter, 60s TTL). Known weakness: anyone can lock a login out for a minute.
  Acceptable for this demo.
- 5xx: clients treat as transient (§5), never as sign-out.

### 1.6 Expired-row cleanup

The auth service deletes sessions whose `expires_at` is more than one day past, once an hour.

## 2. Browser path

### 2.1 Shared TCP client (`frontend/src/chat/adapters/server`)

- `ClientOptions` gains `getToken(): Promise<string>`. HELLO carries the access token.
- `ClientOptions` takes a list of CS addresses (`CHAT_SERVER=127.0.0.1:7001,127.0.0.1:7002`).
  Spread: the first connect starts at index `hash(device_id) % n`, so devices spread across
  nodes and a device returns to the same node on reconnect. Failover: on a connect failure or
  a dropped connection, try the next address in order (wrapping), with the existing backoff
  applied after a full pass fails. Once connected, the client stays on that node until it
  drops; it does not move back to its preferred node. Users never see an address.
- The client calls `getToken` before every connect and reconnect. Owners refresh when the access
  token has under 60s left.
- A HELLO rejection for auth, or a close with reason `session_revoked` / `token_expired`:
  - `token_expired`: reconnect at once with a fresh token (normal every 15 minutes).
  - otherwise: stop reconnecting, report state `signedOut`.

### 2.2 Web bridge (`frontend/scripts/web`)

- `CHAT_SERVER` (comma-separated list) and `CHAT_AUTH_URL` come from the environment,
  defaulting to the local demo (`127.0.0.1:7001,127.0.0.1:7002`, `http://127.0.0.1:8100`). No
  server in any request from the browser. Changing servers means restarting the bridge.
- Action `login {login, password}` replaces `configure`. The bridge calls `/auth/login`, then
  starts the chat session for the returned `user.id`.
- Cookies:
  - `deskflow_rt`: refresh token. `HttpOnly; SameSite=Strict; Path=/api; Max-Age=<session_expires_in>`.
  - `deskflow_device`: `web-<uuid>`, `HttpOnly; SameSite=Strict; Path=/api; Max-Age=1 year`. Not
    secret; created on first login if absent.
  - The old `deskflow_web` cookie is removed.
- Sessions are keyed by refresh-token hash in memory. Access tokens live only in bridge memory.
- A request with `deskflow_rt` but no in-memory session (bridge restart, idle timeout): refresh,
  rebuild the session, set the rotated cookie.
- Refresh is single-flight per session: concurrent tabs wait on the same promise.
- `signOut`: clear cookies and stop the session first, then call `/auth/logout` (one retry
  after 1s). If both fail the snapshot carries the notice "Signed out on this device; the
  server will expire the session."
- Logging in as a different account while `deskflow_rt` is set: sign the old one out first.
  One account per browser at a time.
- Error copy:
  - `invalid_credentials`: "Invalid account name or password"
  - `rate_limited`: "Too many attempts, try again in a minute"
  - `session_ended`: back to the login screen with "Your session ended, please sign in again"
  - network/5xx: "Reconnecting…", keep retrying with backoff.

### 2.3 Login form

A shared `LoginForm` component (`frontend/src/renderer/features/chat/presentation/components`):
account name, password (`autocomplete="current-password"`), Sign in, an error line. Used by
`WebChat.tsx` and `ChatPanel.tsx`. The "no passwords" note and the server field are removed.

## 3. Electron

- IPC `chat:configure {user, server}` is replaced by `chat:login {login, password}` and
  `chat:logout`. The password crosses IPC once and is dropped after `/auth/login`. Tokens never
  reach the renderer; it sees user, connection state, errors.
- Auth URL and CS address come from app config with the local demo defaults, overridable by
  `CHAT_AUTH_URL` and `CHAT_SERVER` at launch.
- Device id: `electron-<uuid>`, created once, stored in settings.
- Refresh token: encrypted with `safeStorage` into userData, following
  `src/main/adapters/db/key-store.ts`. The file also stores the session's absolute expiry (from
  `session_expires_in`) so an expired one is discarded without a network call.
- Startup: a stored, unexpired refresh token is refreshed and the chat opens for that user.
  Otherwise the login screen shows.
- `getToken` is wired to one single-flight refresh in main.
- Logout: delete the stored token, stop the chat session, then `/auth/logout` (same retry and
  notice as the bridge). The user's encrypted SQLite history is kept.
- `session_ended` from any call: delete the stored token, show the login screen with the message.

## 4. Local dev and rollout

- `run.sh` on first run writes a gitignored `backend/.env` with random `CHAT_AUTH_SECRET` and
  `CHAT_DEMO_PASSWORD`. Every backend role and the web bridge read it. No secret is committed or
  printed. `.gitignore` is checked to cover it.
- `backend/scripts/demo.sh` starts `chat auth` on 8100; readiness includes it.
- With the secret set, the core's signed-header check (ZL-M7) is active too.
- `run.sh` runs `chat user add` for `alice` and `bob` with `$CHAT_DEMO_PASSWORD`, skipping
  existing users, and prints "sign in as alice; the password is CHAT_DEMO_PASSWORD in
  backend/.env".
- An empty `CHAT_AUTH_SECRET` still means trusting mode for the backend's own test suites. The
  web bridge and Electron have no trusting mode: they always log in.
- README: a "Signing in" section and the `chat user` commands.

### Stacked draft PRs

Each based on the previous branch. `gh pr list --head <branch>` is checked for each first.

1. `feat/auth-service`: this spec, migration, store session functions, Argon2id, `chat user
   add|disable`, `chat auth`, `sid` claim.
2. `feat/auth-cs-enforce`: CS tracks each connection's `sid`; `auth:revoked` subscription;
   close at token expiry with `token_expired`.
3. `feat/auth-web`: client `getToken`, bridge login/refresh/logout and cookies, `LoginForm`, web
   login.
4. `feat/auth-electron`: main-process auth with `safeStorage`, IPC, Electron login.
5. `feat/auth-devx`: `.env` bootstrap, `demo.sh`/`run.sh`, demo users, README.

## 5. Edge cases

### Failure partway

| Case | Handling |
|---|---|
| Refresh committed, response lost | 30s grace replay (§1.3). After 30s it is reuse and the session is revoked. |
| Login committed, response lost; user retries | Login revokes other live sessions for the same user and device, so orphans do not accumulate. |
| Logout cannot reach `chat auth` | Local state is cleared first; one retry; then the notice. The session expires on its own. |
| `chat auth` down while chatting | Network errors and 5xx are transient: keep the session, show "Reconnecting…", back off. Only 401 signs out. |

### Revocation and expiry

| Case | Handling |
|---|---|
| Access token copied before logout, used for a new HELLO | Refused: `auth:revoked:<sid>` key (§1.4). |
| Missed `auth:revoked` message | The CS closes every connection at its token's `exp` plus leeway with `token_expired`; the client reconnects with a fresh token. A missed kick leaves a connection open 15 minutes at most. |
| `chat user disable` | Revokes all sessions and kicks each. |
| Expired, revoked or reused session | 401 `session_ended`, login screen with the message. |
| Clock skew | Relative `expires_in` values; existing 30s `Leeway` on verification. |

### Same browser, tabs, devices

| Case | Handling |
|---|---|
| Several tabs, one account | Shared cookie, one bridge session, single-flight refresh. |
| Logout in one tab | Other tabs get the signed-out snapshot on their next poll. |
| Another account logs in, same browser | Old session signed out first; device id kept. |
| Same user, browser and Electron | Separate devices and sessions; logout on one does not affect the other. |
| Bridge restart | Session rebuilt from the cookie (§2.2). |

### Chat server nodes

| Case | Handling |
|---|---|
| Preferred CS down at connect | Next address in the list; backoff only after every address failed. |
| Connected CS dies | Reconnect to the next address with a fresh token; the client's existing sync fills the gap. |
| Every CS down | "Reconnecting…" with backoff; not a sign-out. |
| A CS returns | Connected clients stay where they are; new connects use the hash start again. |

## 6. Testing

Backend:
- Unit: login normalization; Argon2id hash/verify; claims with `sid`.
- Store tests (test database per `backend/CLAUDE.md`, never the demo one): login creates a
  session and revokes the same device's older one; rotation keeps `expires_at`; grace replay
  inside 30s; reuse after 30s revokes; expired and revoked return 401; disable revokes all;
  cleanup deletes old rows.
- HTTP tests for `chat auth`: status codes and error bodies, rate limit and `Retry-After`,
  dummy verify on unknown user.
- E2E: login, HELLO, logout, the connection drops; a connection is closed at token expiry and
  the client reconnects.

Frontend:
- Client: `getToken` before each connect; `token_expired` reconnects; `session_revoked` stops;
  start index from the device id hash; failover to the next address; backoff only after a full
  pass.
- Bridge, against a fake auth server: login/refresh/logout; cookie attributes; rebuild after
  restart; two concurrent requests trigger one refresh; logout with auth down clears locally;
  switching account signs the old one out.
- Electron main, with fake `safeStorage` and auth server: restore on startup; expired stored
  token discarded; logout; `session_ended` handling.
- IPC/preload contract tests for `chat:login` / `chat:logout`.
- Playwright e2e (web and Electron) log in with a password.

End to end on a real database (requested in review). Each runner uses its own database, never
the demo one:
- Backend (`backend/e2e`, database `chat_e2e`): real `chat auth`, core and CS processes. alice
  and bob are created with `chat user add`, log in over HTTP, HELLO with their tokens; alice
  sends in Conversation 1; bob receives the DELIVER; the row is in `messages` with alice's user
  and device; an `auth_sessions` row exists per login; logout revokes it and bob's connection
  drops.
- Browser (`scripts/test-live.sh ui`, database `chat_ui_test`): two Playwright contexts log in as
  alice and bob through the real bridge; alice sends; bob sees it; the message is in `messages`
  (checked with `psql` through `docker compose exec`); reloading alice's page keeps her signed in
  and shows the history; Sign out returns to the login form; a wrong password shows
  "Invalid account name or password".

Side-by-side demo (requested for presenting): one command opens the Electron app (left half of
the screen) and a visible Chromium window (right half) against the local stack and plays the
scenario in §7 with pauses between steps, as a Playwright run that also asserts each step.

## 7. Demo scenario

PC (Electron) = alice, browser = bob, both against `./run.sh`'s stack.

1. Browser: wrong password → "Invalid account name or password".
2. PC logs in as alice, browser logs in as bob.
3. alice sends, bob sees it; bob replies, alice sees it.
4. Browser reloads → bob still signed in, history shown.
5. Browser signs out → login form; PC stays online; alice sends again.
6. Browser logs back in as bob → the message sent while he was out is there (saved).
7. Operator runs `chat user disable bob` → browser shows "Your session ended, please sign in
   again" within a second; bob's login now fails; `chat user enable bob` → login works.
8. PC signs out → login form; relaunching the PC app shows the login form (token deleted).
