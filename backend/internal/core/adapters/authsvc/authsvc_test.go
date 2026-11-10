package authsvc

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

// secret is the HS256 key the test service signs with.
var secret = []byte("test-secret-test-secret-test-secret")

// testPassword is the password every test user gets. Its Argon2id hash is made once because a
// derivation costs tens of milliseconds and ~19 MiB.
const testPassword = "correct horse battery"

var testHash = sync.OnceValue(func() string {
	h, err := auth.HashPassword(testPassword)
	if err != nil {
		panic(err)
	}
	return h
})

// clock is the service's injectable Now. The store keeps its own clock (the database's now()), so
// moving this only moves JWT iat/exp and logout's age check, never refresh grace or expiry.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time  { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) Set(t time.Time) { c.mu.Lock(); defer c.mu.Unlock(); c.t = t }

type env struct {
	t     *testing.T
	st    *postgres.Pool
	rdb   *redis.Client
	svc   *Service
	h     http.Handler
	clk   *clock
	pgURL string
}

// newEnv builds a service over the private test Postgres and Redis. The clock starts at the real
// time so it agrees with the database-computed expires_at.
func newEnv(t *testing.T) *env {
	t.Helper()
	url := testenv.PGURL(t)
	rdb := testenv.Redis(t)
	st, err := postgres.Open(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	clk := &clock{t: time.Now()}
	svc := New(Config{Store: st, Redis: rdb, Secret: secret, Now: clk.Now})
	return &env{t: t, st: st, rdb: rdb, svc: svc, h: svc.Handler(), clk: clk, pgURL: url}
}

// user creates an account with testPassword. Users are not truncated between tests, so names are
// made unique.
func (e *env) user(base string) string {
	e.t.Helper()
	login := fmt.Sprintf("%s-%d", base, time.Now().UnixNano())
	if err := e.st.CreateUser(context.Background(), login, "Display "+base, testHash()); err != nil {
		e.t.Fatal(err)
	}
	return login
}

func (e *env) post(path, body string, hdr ...string) *httptest.ResponseRecorder {
	e.t.Helper()
	r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	for i := 0; i+1 < len(hdr); i += 2 {
		r.Header.Set(hdr[i], hdr[i+1])
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	return w
}

func loginBody(login, pw, dev string) string {
	b, _ := json.Marshal(map[string]string{"login": login, "password": pw, "device_id": dev, "platform": "web"})
	return string(b)
}

func (e *env) login(login, pw, dev string) *httptest.ResponseRecorder {
	return e.post("/auth/login", loginBody(login, pw, dev))
}

func (e *env) refresh(tok string) *httptest.ResponseRecorder {
	b, _ := json.Marshal(map[string]string{"refresh_token": tok})
	return e.post("/auth/refresh", string(b))
}

func (e *env) logout(access string) *httptest.ResponseRecorder {
	return e.post("/auth/logout", "", "Authorization", "Bearer "+access)
}

func decodeTokens(t *testing.T, w *httptest.ResponseRecorder) TokenResponse {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d body %s, want 200", w.Code, w.Body)
	}
	var tr TokenResponse
	if err := json.Unmarshal(w.Body.Bytes(), &tr); err != nil {
		t.Fatal(err)
	}
	return tr
}

func wantErr(t *testing.T, w *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if w.Code != status || strings.TrimSpace(w.Body.String()) != fmt.Sprintf(`{"error":%q}`, code) {
		t.Fatalf("got %d %q, want %d {\"error\":%q}", w.Code, w.Body, status, code)
	}
}

// subscribe returns a channel of session ids published on auth:revoked, subscribed before return.
func (e *env) subscribe() <-chan string {
	e.t.Helper()
	sub := e.rdb.Subscribe(context.Background(), proto.ChannelAuthRevoked)
	e.t.Cleanup(func() { sub.Close() })
	if _, err := sub.Receive(context.Background()); err != nil {
		e.t.Fatal(err)
	}
	out := make(chan string, 8)
	go func() {
		for m := range sub.Channel() {
			out <- m.Payload
		}
	}()
	return out
}

func wantKick(t *testing.T, ch <-chan string, sid string) {
	t.Helper()
	select {
	case got := <-ch:
		if got != sid {
			t.Fatalf("kick = %q, want %q", got, sid)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("no kick for %s on auth:revoked", sid)
	}
}

func TestLoginOK(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	w := e.login(login, testPassword, "web-1")
	tr := decodeTokens(t, w)
	if tr.AccessToken == "" || tr.RefreshToken == "" || tr.AccessExpiresIn != 900 || tr.SessionExpiresIn != 604800 {
		t.Fatalf("response = %+v", tr)
	}
	if tr.User.ID != login || tr.User.DisplayName != "Display alice" {
		t.Fatalf("user = %+v", tr.User)
	}
	c, err := auth.Verify(secret, tr.AccessToken, e.clk.Now())
	if err != nil || c.Sub != login || c.Dev != "web-1" || c.Sid == "" {
		t.Fatalf("claims = %+v, %v", c, err)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store on a token response", cc)
	}
	// 32 random bytes, base64url without padding, is 43 characters.
	if len(tr.RefreshToken) != 43 || strings.ContainsAny(tr.RefreshToken, "+/=") {
		t.Fatalf("refresh token %q is not 32 bytes of unpadded base64url", tr.RefreshToken)
	}
	// The login is normalized, so a differently written one reaches the same account.
	if w := e.login("  "+strings.ToUpper(login)+" ", testPassword, "web-2"); w.Code != 200 {
		t.Fatalf("login with an unnormalized name = %d %s", w.Code, w.Body)
	}
}

func TestLoginWrongPasswordAndUnknownUserSameBody(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	wrong := e.login(login, "nope", "web-1")
	unknown := e.login("nobody-"+login, "nope", "web-1")
	wantErr(t, wrong, 401, "invalid_credentials")
	wantErr(t, unknown, 401, "invalid_credentials")
	if wrong.Body.String() != unknown.Body.String() {
		t.Fatalf("bodies differ: %q vs %q", wrong.Body, unknown.Body)
	}
	// A login that cannot be a valid name is still just invalid credentials, not a format oracle.
	wantErr(t, e.login("bad name!", "x", "web-1"), 401, "invalid_credentials")
}

func TestLoginRateLimited(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	for i := 1; i <= 5; i++ {
		wantErr(t, e.login(login, "wrong", "web-1"), 401, "invalid_credentials")
	}
	w := e.login(login, "wrong", "web-1")
	wantErr(t, w, 429, "rate_limited")
	ra := w.Header().Get("Retry-After")
	var secs int
	if _, err := fmt.Sscanf(ra, "%d", &secs); err != nil || secs < 1 || secs > 60 {
		t.Fatalf("Retry-After = %q, want 1..60 seconds", ra)
	}
	// Inside the window even the right password is refused.
	wantErr(t, e.login(login, testPassword, "web-1"), 429, "rate_limited")
	// The limit is per login: another account is unaffected.
	other := e.user("bob")
	if w := e.login(other, testPassword, "web-1"); w.Code != 200 {
		t.Fatalf("other login = %d", w.Code)
	}
	ttl, err := e.rdb.TTL(context.Background(), "auth:fail:"+login).Result()
	if err != nil || ttl <= 0 || ttl > 60*time.Second {
		t.Fatalf("auth:fail ttl = %v, %v; want 0 < ttl <= 60s", ttl, err)
	}
	// Once the key expires the account can log in again.
	e.rdb.Del(context.Background(), "auth:fail:"+login)
	if w := e.login(login, testPassword, "web-1"); w.Code != 200 {
		t.Fatalf("login after the window = %d", w.Code)
	}
}

// TestLoginFailureTTLNotExtended: the 60 s window starts at the first failure; later failures
// must not push it out or an attacker's own guesses would keep a login locked. A counter that
// somehow has no expiry is repaired instead of locking the login for good.
func TestLoginFailureTTLNotExtended(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	key := "auth:fail:" + login
	ctx := context.Background()
	e.login(login, "wrong", "web-1")
	// Pretend 40 s of the window have passed.
	e.rdb.Expire(ctx, key, 20*time.Second)
	e.login(login, "wrong", "web-1")
	ttl, _ := e.rdb.TTL(ctx, key).Result()
	if ttl <= 0 || ttl > 20*time.Second {
		t.Fatalf("ttl after a second failure = %v, want it kept at or below 20s", ttl)
	}
	e.rdb.Set(ctx, key, 7, 0)
	wantErr(t, e.login(login, testPassword, "web-1"), 429, "rate_limited")
	if ttl, _ := e.rdb.TTL(ctx, key).Result(); ttl <= 0 {
		t.Fatalf("a counter without TTL was left to lock the login forever (ttl %v)", ttl)
	}
}

func TestLoginDisabledUser(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	if _, err := e.st.DisableUser(context.Background(), login); err != nil {
		t.Fatal(err)
	}
	wantErr(t, e.login(login, testPassword, "web-1"), 401, "invalid_credentials")
}

func TestLoginRevokedDevice(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	if w := e.login(login, testPassword, "web-1"); w.Code != 200 {
		t.Fatal(w.Body)
	}
	e.exec(`UPDATE devices SET revoked_at = now() WHERE user_id = $1 AND device_id = 'web-1'`, login)
	wantErr(t, e.login(login, testPassword, "web-1"), 403, "device_revoked")
}

// exec runs SQL on the test database, for state the service API does not expose.
func (e *env) exec(sql string, args ...any) {
	e.t.Helper()
	conn, err := pgx.Connect(context.Background(), e.pgURL)
	if err != nil {
		e.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	if _, err := conn.Exec(context.Background(), sql, args...); err != nil {
		e.t.Fatal(err)
	}
}

// backdate moves the session's last rotation into the past, because the store's grace window runs
// on the database clock, which the service's Now does not drive.
func (e *env) backdate(sid string, d time.Duration) {
	e.t.Helper()
	e.exec(`UPDATE auth_sessions SET rotated_at = rotated_at - make_interval(secs => $2) WHERE session_id = $1::uuid`,
		sid, d.Seconds())
}

func (e *env) expiresAt(sid string) time.Time {
	e.t.Helper()
	conn, err := pgx.Connect(context.Background(), e.pgURL)
	if err != nil {
		e.t.Fatal(err)
	}
	defer conn.Close(context.Background())
	var at time.Time
	if err := conn.QueryRow(context.Background(),
		`SELECT expires_at FROM auth_sessions WHERE session_id = $1::uuid`, sid).Scan(&at); err != nil {
		e.t.Fatal(err)
	}
	return at
}

func TestRefreshFlow(t *testing.T) {
	e := newEnv(t)
	kicks := e.subscribe()
	login := e.user("alice")
	first := decodeTokens(t, e.login(login, testPassword, "web-1"))
	sid := mustClaims(t, first.AccessToken).Sid

	second := decodeTokens(t, e.refresh(first.RefreshToken))
	if second.RefreshToken == first.RefreshToken || second.AccessToken == "" || second.User.ID != login {
		t.Fatalf("rotation response = %+v", second)
	}
	if got := mustClaims(t, second.AccessToken); got.Sid != sid || got.Sub != login || got.Dev != "web-1" {
		t.Fatalf("refreshed claims = %+v", got)
	}
	// The client lost that response and presents the old token again within grace: it works.
	third := decodeTokens(t, e.refresh(first.RefreshToken))
	if third.RefreshToken == second.RefreshToken || third.RefreshToken == first.RefreshToken {
		t.Fatal("grace replay returned an old refresh token")
	}
	// After the grace window the old token is reuse: the session ends and the CS fleet is told.
	e.backdate(sid, 31*time.Second)
	wantErr(t, e.refresh(first.RefreshToken), 401, "session_ended")
	wantKick(t, kicks, sid)
	if n, _ := e.rdb.Exists(context.Background(), RevokedKey(sid)).Result(); n != 1 {
		t.Fatal("reuse did not set the deny key")
	}
	// The newest token died with the session.
	wantErr(t, e.refresh(third.RefreshToken), 401, "session_ended")
}

func TestRefreshUnknownToken(t *testing.T) {
	e := newEnv(t)
	wantErr(t, e.refresh("not-a-token"), 401, "session_ended")
}

func mustClaims(t *testing.T, tok string) auth.Claims {
	t.Helper()
	c, err := auth.Verify(secret, tok, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// TestAccessTTLCappedAtSession: five minutes before the session's absolute end, a refreshed access
// token must not outlive the session, and its relative lifetime says so.
func TestAccessTTLCappedAtSession(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	loginAt := e.clk.Now()
	first := decodeTokens(t, e.login(login, testPassword, "web-1"))
	sid := mustClaims(t, first.AccessToken).Sid
	end := e.expiresAt(sid)

	e.clk.Set(loginAt.Add(7*24*time.Hour - 5*time.Minute))
	second := decodeTokens(t, e.refresh(first.RefreshToken))
	c, err := auth.VerifyForLogout(secret, second.AccessToken, e.clk.Now(), 8*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if c.Exp != end.Unix() {
		t.Fatalf("access exp = %d, want the session expiry %d", c.Exp, end.Unix())
	}
	if second.AccessExpiresIn < 295 || second.AccessExpiresIn > 300 || second.SessionExpiresIn != second.AccessExpiresIn {
		t.Fatalf("expires_in = %d / %d, want about 300 for both", second.AccessExpiresIn, second.SessionExpiresIn)
	}
}

func TestLogoutRevokesAndPublishes(t *testing.T) {
	e := newEnv(t)
	kicks := e.subscribe()
	login := e.user("alice")
	tr := decodeTokens(t, e.login(login, testPassword, "web-1"))
	sid := mustClaims(t, tr.AccessToken).Sid

	if w := e.logout(tr.AccessToken); w.Code != 204 || w.Body.Len() != 0 {
		t.Fatalf("logout = %d %q, want 204", w.Code, w.Body)
	}
	wantKick(t, kicks, sid)
	wantErr(t, e.refresh(tr.RefreshToken), 401, "session_ended")
	if w := e.logout(tr.AccessToken); w.Code != 204 {
		t.Fatalf("second logout = %d, want 204", w.Code)
	}
}

func TestLogoutWithExpiredAccessToken(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	tr := decodeTokens(t, e.login(login, testPassword, "web-1"))
	e.clk.Set(e.clk.Now().Add(20 * time.Minute))
	if _, err := auth.Verify(secret, tr.AccessToken, e.clk.Now()); err == nil {
		t.Fatal("test premise: the access token should have expired")
	}
	if w := e.logout(tr.AccessToken); w.Code != 204 {
		t.Fatalf("logout with an expired token = %d %s, want 204", w.Code, w.Body)
	}
}

func TestLogoutSetsRevokedKey(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	tr := decodeTokens(t, e.login(login, testPassword, "web-1"))
	sid := mustClaims(t, tr.AccessToken).Sid
	if w := e.logout(tr.AccessToken); w.Code != 204 {
		t.Fatal(w.Body)
	}
	ttl, err := e.rdb.TTL(context.Background(), "auth:revoked:"+sid).Result()
	if err != nil || ttl <= 0 || ttl > 960*time.Second {
		t.Fatalf("auth:revoked:%s ttl = %v, %v; want 0 < ttl <= 960s", sid, ttl, err)
	}
}

func TestLoginAfterLogoutNewSession(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	first := decodeTokens(t, e.login(login, testPassword, "web-1"))
	if w := e.logout(first.AccessToken); w.Code != 204 {
		t.Fatal(w.Body)
	}
	second := decodeTokens(t, e.login(login, testPassword, "web-1"))
	if mustClaims(t, first.AccessToken).Sid == mustClaims(t, second.AccessToken).Sid {
		t.Fatal("a second login reused the ended session id")
	}
}

// TestLogoutWithoutSid: a `chat token` token has no session to end, so logout refuses it.
func TestLogoutWithoutSid(t *testing.T) {
	e := newEnv(t)
	now := e.clk.Now()
	tok := auth.Mint(secret, auth.Claims{Sub: "alice", Dev: "phone", Iss: auth.Issuer, Aud: auth.Audience,
		Iat: now.Unix(), Exp: now.Add(time.Hour).Unix()})
	wantErr(t, e.logout(tok), 401, "session_ended")
	wantErr(t, e.logout("garbage"), 401, "session_ended")
	wantErr(t, e.post("/auth/logout", ""), 401, "session_ended")
	// A signed token whose sid is not a session id is rejected before it reaches SQL's ::uuid cast.
	odd := auth.Mint(secret, auth.Claims{Sub: "alice", Dev: "phone", Sid: "not-a-uuid", Iss: auth.Issuer,
		Aud: auth.Audience, Iat: now.Unix(), Exp: now.Add(time.Hour).Unix()})
	wantErr(t, e.logout(odd), 401, "session_ended")
	// A token older than the session lifetime cannot end anything either.
	old := now.Add(-8 * 24 * time.Hour)
	stale := auth.Mint(secret, auth.Claims{Sub: "alice", Dev: "phone", Sid: "7d0a0a6e-0000-4000-8000-000000000000",
		Iss: auth.Issuer, Aud: auth.Audience, Iat: old.Unix(), Exp: old.Add(15 * time.Minute).Unix()})
	wantErr(t, e.logout(stale), 401, "session_ended")
}

func TestBadRequests(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	big := `{"login":"` + login + `","password":"` + strings.Repeat("x", 5000) + `","device_id":"d","platform":"web"}`
	cases := map[string]string{
		"oversized":        big,
		"not json":         `{`,
		"empty":            ``,
		"missing login":    `{"password":"p","device_id":"d","platform":"web"}`,
		"missing password": `{"login":"a","device_id":"d","platform":"web"}`,
		"missing device":   `{"login":"a","password":"p","platform":"web"}`,
		"bad platform":     `{"login":"a","password":"p","device_id":"d","platform":"toaster"}`,
		"missing platform": `{"login":"a","password":"p","device_id":"d"}`,
		"long device":      `{"login":"a","password":"p","device_id":"` + strings.Repeat("d", 129) + `","platform":"web"}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) { wantErr(t, e.post("/auth/login", body), 400, "bad_request") })
	}
	wantErr(t, e.post("/auth/refresh", `{}`), 400, "bad_request")
	wantErr(t, e.post("/auth/refresh", `{`), 400, "bad_request")
	// Unknown fields are not fatal: a newer client may send more.
	extra := `{"login":"` + login + `","password":"` + testPassword + `","device_id":"d","platform":"cli","future":1}`
	if w := e.post("/auth/login", extra); w.Code != 200 {
		t.Fatalf("unknown field: %d %s", w.Code, w.Body)
	}
}

// TestRevokedTTLTracksAccessTTL: the CS refuses a revoked sid for RevokedTTL, which must cover the
// longest access token this service can mint plus a minute; a test, not just a comment, keeps the
// two from drifting apart.
func TestRevokedTTLTracksAccessTTL(t *testing.T) {
	if got := RevokedTTL; got != 960*time.Second || DefaultAccessTTL != 15*time.Minute {
		t.Fatalf("RevokedTTL = %v, DefaultAccessTTL = %v", RevokedTTL, DefaultAccessTTL)
	}
	s := New(Config{Secret: secret})
	if s.cfg.AccessTTL != DefaultAccessTTL || s.cfg.SessionTTL != 168*time.Hour || s.cfg.Grace != 30*time.Second {
		t.Fatalf("defaults = %+v", s.cfg)
	}
	defer func() {
		if recover() == nil {
			t.Fatal("an AccessTTL above the revoked-key coverage was accepted")
		}
	}()
	New(Config{Secret: secret, AccessTTL: time.Hour})
}

// TestArgonConcurrencyIsBounded: concurrent logins share a few derivation slots instead of each
// allocating ~19 MiB at once, and a caller whose context ends stops waiting for a slot.
func TestArgonConcurrencyIsBounded(t *testing.T) {
	s := New(Config{Secret: secret})
	n := cap(s.argon)
	if n < 2 {
		t.Fatalf("argon slots = %d, want at least 2", n)
	}
	for range n {
		if err := s.acquire(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := s.acquire(ctx); err == nil {
		t.Fatal("acquired a slot beyond the cap")
	}
	s.release()
	if err := s.acquire(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// TestRateLimitHoldsUnderConcurrency: the attempt is counted before the password is checked, so a
// burst of parallel wrong guesses cannot all slip past the limit. At most five may be judged
// (401); every other one is refused (429) without Argon2 work.
func TestRateLimitHoldsUnderConcurrency(t *testing.T) {
	e := newEnv(t)
	login := e.user("alice")
	const n = 20
	codes := make([]int, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = e.login(login, "wrong", "web-1").Code
		}()
	}
	wg.Wait()
	var unauthorized, limited int
	for _, c := range codes {
		switch c {
		case 401:
			unauthorized++
		case 429:
			limited++
		default:
			t.Fatalf("unexpected status %d in %v", c, codes)
		}
	}
	if unauthorized > maxFailures || limited < n-maxFailures || limited == 0 {
		t.Fatalf("%d x 401, %d x 429 of %d concurrent wrong logins; want at most %d x 401 and the rest 429",
			unauthorized, limited, n, maxFailures)
	}
}

// TestSuccessfulLoginsAreNotCounted: a correct password gives its reservation back, so many good
// logins never lock the account, and the counter is gone afterwards.
func TestSuccessfulLoginsAreNotCounted(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	login := e.user("alice")
	for i := range 8 {
		if w := e.login(login, testPassword, fmt.Sprintf("web-%d", i)); w.Code != 200 {
			t.Fatalf("login %d = %d %s", i, w.Code, w.Body)
		}
	}
	if n, _ := e.rdb.Exists(ctx, "auth:fail:"+login).Result(); n != 0 {
		t.Fatal("successful logins left a failure counter behind")
	}
	// A success after two failures leaves exactly those two failures, with the window untouched.
	other := e.user("bob")
	e.login(other, "wrong", "d")
	e.login(other, "wrong", "d")
	ttlBefore, _ := e.rdb.TTL(ctx, "auth:fail:"+other).Result()
	if w := e.login(other, testPassword, "d"); w.Code != 200 {
		t.Fatal(w.Body)
	}
	if got, _ := e.rdb.Get(ctx, "auth:fail:"+other).Int(); got != 2 {
		t.Fatalf("counter after fail, fail, success = %d, want 2", got)
	}
	if ttl, _ := e.rdb.TTL(ctx, "auth:fail:"+other).Result(); ttl <= 0 || ttl > ttlBefore {
		t.Fatalf("ttl %v after release, was %v: release must not recreate or extend it", ttl, ttlBefore)
	}
}

// TestRevocationWritesSurviveCancelledRequest: refresh reuse has already committed the revocation
// in Postgres when the kick is sent. If the client has hung up, the deny key and the publish must
// still happen, or the dead session's access token would work for up to 15 minutes.
func TestRevocationWritesSurviveCancelledRequest(t *testing.T) {
	e := newEnv(t)
	kicks := e.subscribe()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := e.svc.announce(ctx, "sid-cancelled"); err != nil {
		t.Fatalf("announce on a cancelled request context: %v", err)
	}
	if n, _ := e.rdb.Exists(context.Background(), RevokedKey("sid-cancelled")).Result(); n != 1 {
		t.Fatal("deny key missing after a cancelled request")
	}
	wantKick(t, kicks, "sid-cancelled")

	// The attempt counter is reserved and released the same way.
	if over, _, err := e.svc.reserveAttempt(ctx, "ghost"); err != nil || over {
		t.Fatalf("reserve on a cancelled context = %v, %v", over, err)
	}
	e.svc.releaseAttempt(ctx, "ghost")
	if n, _ := e.rdb.Exists(context.Background(), "auth:fail:ghost").Result(); n != 0 {
		t.Fatal("release on a cancelled context left the counter behind")
	}
}

func TestCleanupStopsWithContext(t *testing.T) {
	e := newEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { e.svc.Cleanup(ctx); close(done) }()
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Cleanup did not return after its context ended")
	}
}
