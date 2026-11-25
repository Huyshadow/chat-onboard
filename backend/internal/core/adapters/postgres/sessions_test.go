package postgres

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// testGrace is the refresh grace window the tests pass; the auth service passes 30 s (spec §1.3).
const testGrace = 30 * time.Second

// loginUser creates a user with a login for a test. Names come from uniq because users are not
// truncated between tests. The "hash" is opaque to the store, so a fixed string stands in for an
// Argon2id PHC string and the test needs no import of internal/auth.
func loginUser(t *testing.T, st fixture, base string) string {
	t.Helper()
	login := uniq(base)
	if err := st.CreateUser(context.Background(), login, "Display "+base, "phc-"+login); err != nil {
		t.Fatal(err)
	}
	return login
}

// newSession logs the user in on a device with a refresh hash made unique by the caller.
func newSession(t *testing.T, st fixture, user, device, hash string) Session {
	t.Helper()
	s, err := st.CreateSession(context.Background(), NewSession{
		UserID: user, DeviceID: device, Platform: "web", RefreshHash: hash, TTL: 7 * 24 * time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// sessionRow is what the tests read back to check rotation columns the API does not expose.
type sessionRow struct {
	refresh   string
	previous  *string
	rotatedAt *time.Time
	expiresAt time.Time
	revokedAt *time.Time
}

func readRow(t *testing.T, st fixture, id string) sessionRow {
	t.Helper()
	var r sessionRow
	err := st.pgx.QueryRow(context.Background(), `
		SELECT refresh_token_hash, previous_token_hash, rotated_at, expires_at, revoked_at
		FROM auth_sessions WHERE session_id = $1::uuid`, id).
		Scan(&r.refresh, &r.previous, &r.rotatedAt, &r.expiresAt, &r.revokedAt)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestCreateUserAndLookup(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	login := uniq("alice")
	if err := st.CreateUser(ctx, login, "Alice", "phc-hash"); err != nil {
		t.Fatal(err)
	}
	u, err := st.UserForLogin(ctx, login)
	if err != nil {
		t.Fatal(err)
	}
	if u.ID != login || u.DisplayName != "Alice" || u.PasswordHash != "phc-hash" || u.Disabled {
		t.Fatalf("UserForLogin = %+v", u)
	}
	if err := st.CreateUser(ctx, login, "Other", "phc-2"); !errors.Is(err, ErrUserExists) {
		t.Fatalf("second CreateUser: err = %v, want ErrUserExists", err)
	}
	if _, err := st.UserForLogin(ctx, uniq("nobody")); !errors.Is(err, ErrNoUser) {
		t.Fatalf("unknown login: err = %v, want ErrNoUser", err)
	}
}

// TestCreateUserClaimsLoginlessUser: Save auto-registers users with no login (the seed alice and
// bob are such rows). CreateUser must give one a login rather than collide on the user_id key,
// and only once.
func TestCreateUserClaimsLoginlessUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := uniq("auto")
	if _, _, err := st.Save(ctx, sendAs(user, "phone", "c-1"), 1, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UserForLogin(ctx, user); !errors.Is(err, ErrNoUser) {
		t.Fatalf("auto-registered user already has a login: err = %v", err)
	}
	if err := st.CreateUser(ctx, user, "Auto User", "phc-claimed"); err != nil {
		t.Fatalf("CreateUser on a login-less user: %v", err)
	}
	u, err := st.UserForLogin(ctx, user)
	if err != nil {
		t.Fatal(err)
	}
	if u.ID != user || u.DisplayName != "Auto User" || u.PasswordHash != "phc-claimed" {
		t.Fatalf("UserForLogin = %+v", u)
	}
	if err := st.CreateUser(ctx, user, "Again", "phc-other"); !errors.Is(err, ErrUserExists) {
		t.Fatalf("second CreateUser: err = %v, want ErrUserExists", err)
	}
	if u2, _ := st.UserForLogin(ctx, user); u2.PasswordHash != "phc-claimed" {
		t.Fatal("a refused CreateUser overwrote the password hash")
	}
}

// TestEnableUser: enable clears the flag so Save works again, leaves the revoked sessions
// revoked, is idempotent, and reports an unknown user.
func TestEnableUser(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "enable")
	s := newSession(t, st, user, "web-1", uniq("h"))
	if _, err := st.DisableUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	if err := st.EnableUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	if err := st.EnableUser(ctx, user); err != nil {
		t.Fatalf("second EnableUser: %v", err)
	}
	if u, err := st.UserForLogin(ctx, user); err != nil || u.Disabled {
		t.Fatalf("after enable: %+v, %v", u, err)
	}
	if _, _, err := st.Save(ctx, sendAs(user, "phone", "c-1"), 1, nil); err != nil {
		t.Fatalf("append after enable: %v", err)
	}
	if readRow(t, st, s.ID).revokedAt == nil {
		t.Fatal("enable un-revoked a session")
	}
	if err := st.EnableUser(ctx, uniq("ghost")); !errors.Is(err, ErrNoUser) {
		t.Fatalf("unknown user: err = %v, want ErrNoUser", err)
	}
}

func TestCreateSessionRevokesSameDevice(t *testing.T) {
	st := open(t)
	user := loginUser(t, st, "dev")
	first := newSession(t, st, user, "web-1", uniq("h1"))
	other := newSession(t, st, user, "web-2", uniq("h2"))
	second := newSession(t, st, user, "web-1", uniq("h3"))

	if n := count(t, st, `SELECT count(*) FROM auth_sessions WHERE user_id = $1 AND device_id = 'web-1' AND revoked_at IS NULL`, user); n != 1 {
		t.Fatalf("live sessions on web-1 = %d, want 1", n)
	}
	if readRow(t, st, first.ID).revokedAt == nil {
		t.Fatal("the first web-1 session was not revoked")
	}
	if readRow(t, st, second.ID).revokedAt != nil || readRow(t, st, other.ID).revokedAt != nil {
		t.Fatal("the new web-1 session or the web-2 session was revoked")
	}
	if second.DisplayName != "Display dev" || second.UserID != user || second.DeviceID != "web-1" {
		t.Fatalf("session = %+v", second)
	}
}

func TestCreateSessionRevokedDevice(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "rev")
	newSession(t, st, user, "phone", uniq("h"))
	if err := st.RevokeDevice(ctx, user, "phone"); err != nil {
		t.Fatal(err)
	}
	_, err := st.CreateSession(ctx, NewSession{UserID: user, DeviceID: "phone", Platform: "web",
		RefreshHash: uniq("h2"), TTL: time.Hour})
	if !errors.Is(err, chat.ErrDeviceRevoked) {
		t.Fatalf("CreateSession on a revoked device: err = %v, want chat.ErrDeviceRevoked", err)
	}
}

func TestRefreshRotatesKeepsExpiry(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "rot")
	a, b := uniq("A"), uniq("B")
	s := newSession(t, st, user, "web-1", a)
	before := readRow(t, st, s.ID)

	got, err := st.RefreshSession(ctx, a, b, testGrace)
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != s.ID || got.UserID != user || got.DeviceID != "web-1" || got.DisplayName != "Display rot" {
		t.Fatalf("refreshed session = %+v", got)
	}
	after := readRow(t, st, s.ID)
	if after.refresh != b || after.previous == nil || *after.previous != a || after.rotatedAt == nil {
		t.Fatalf("row after rotation = %+v", after)
	}
	if !after.expiresAt.Equal(before.expiresAt) || !got.ExpiresAt.Equal(before.expiresAt) {
		t.Fatalf("expires_at changed: before %v, after %v, returned %v", before.expiresAt, after.expiresAt, got.ExpiresAt)
	}
}

func TestRefreshGraceReplay(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "grace")
	a, b, c := uniq("A"), uniq("B"), uniq("C")
	s := newSession(t, st, user, "web-1", a)
	if _, err := st.RefreshSession(ctx, a, b, testGrace); err != nil {
		t.Fatal(err)
	}
	// Put the real rotation 10 s in the past so a replay that wrongly re-stamped it is visible.
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET rotated_at = now() - interval '10 seconds' WHERE session_id = $1::uuid`, s.ID); err != nil {
		t.Fatal(err)
	}
	rotated := readRow(t, st, s.ID).rotatedAt
	// The client lost the response carrying B and presents A again, still inside the window.
	if _, err := st.RefreshSession(ctx, a, c, testGrace); err != nil {
		t.Fatalf("grace replay: %v", err)
	}
	row := readRow(t, st, s.ID)
	if row.refresh != c || row.previous == nil || *row.previous != a {
		t.Fatalf("row after replay = %+v, want refresh C and previous A", row)
	}
	if rotated == nil || row.rotatedAt == nil || !row.rotatedAt.Equal(*rotated) {
		t.Fatalf("a grace replay moved rotated_at: %v -> %v", rotated, row.rotatedAt)
	}
	// B went out in the lost response and is now dead; presenting it does not end the session.
	if _, err := st.RefreshSession(ctx, b, uniq("D"), testGrace); !errors.Is(err, ErrSessionEnded) {
		t.Fatalf("refresh with the superseded token: err = %v, want ErrSessionEnded", err)
	}
	if readRow(t, st, s.ID).revokedAt != nil {
		t.Fatal("presenting the dead token revoked the session")
	}
	// C, the current token, still refreshes.
	if _, err := st.RefreshSession(ctx, c, uniq("E"), testGrace); err != nil {
		t.Fatalf("refresh with the current token after a replay: %v", err)
	}
}

// TestRefreshGraceDoesNotSlide: replaying A inside the window must not extend it. Once 31 s have
// passed since the real rotation, A is reuse and revokes the session, even though a replay
// happened at 20 s.
func TestRefreshGraceDoesNotSlide(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "slide")
	a, b, c := uniq("A"), uniq("B"), uniq("C")
	s := newSession(t, st, user, "web-1", a)
	if _, err := st.RefreshSession(ctx, a, b, testGrace); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET rotated_at = now() - interval '20 seconds' WHERE session_id = $1::uuid`, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RefreshSession(ctx, a, c, testGrace); err != nil {
		t.Fatalf("replay at 20 s: %v", err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET rotated_at = rotated_at - interval '11 seconds' WHERE session_id = $1::uuid`, s.ID); err != nil {
		t.Fatal(err)
	}
	_, err := st.RefreshSession(ctx, a, uniq("D"), testGrace)
	var ended *SessionEndedError
	if !errors.As(err, &ended) || ended.SessionID != s.ID {
		t.Fatalf("A at 31 s after the real rotation: err = %v, want *SessionEndedError", err)
	}
}

// TestRefreshOldTokenOnRevokedSession: a previous token presented after the session was already
// revoked is a plain ErrSessionEnded, not a second reuse (so no second kick).
func TestRefreshOldTokenOnRevokedSession(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "oldrev")
	a, b := uniq("A"), uniq("B")
	s := newSession(t, st, user, "web-1", a)
	if _, err := st.RefreshSession(ctx, a, b, testGrace); err != nil {
		t.Fatal(err)
	}
	if err := st.RevokeSession(ctx, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET rotated_at = now() - interval '31 seconds' WHERE session_id = $1::uuid`, s.ID); err != nil {
		t.Fatal(err)
	}
	_, err := st.RefreshSession(ctx, a, uniq("C"), testGrace)
	var ended *SessionEndedError
	if !errors.Is(err, ErrSessionEnded) || errors.As(err, &ended) {
		t.Fatalf("old token on a revoked session: err = %v, want plain ErrSessionEnded", err)
	}
}

func TestRefreshReuseRevokes(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "reuse")
	a, b := uniq("A"), uniq("B")
	s := newSession(t, st, user, "web-1", a)
	if _, err := st.RefreshSession(ctx, a, b, testGrace); err != nil {
		t.Fatal(err)
	}
	// Tests move the database clock's view by backdating rotated_at: RefreshSession has no clock.
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET rotated_at = now() - interval '31 seconds' WHERE session_id = $1::uuid`, s.ID); err != nil {
		t.Fatal(err)
	}
	_, err := st.RefreshSession(ctx, a, uniq("C"), testGrace)
	var ended *SessionEndedError
	if !errors.As(err, &ended) || ended.SessionID != s.ID {
		t.Fatalf("reuse: err = %v, want *SessionEndedError for %s", err, s.ID)
	}
	if !errors.Is(err, ErrSessionEnded) {
		t.Fatal("SessionEndedError must wrap ErrSessionEnded")
	}
	if readRow(t, st, s.ID).revokedAt == nil {
		t.Fatal("reuse did not revoke the session")
	}
	// The legitimate holder of B is signed out too, and that is a plain ended session (already revoked).
	_, err = st.RefreshSession(ctx, b, uniq("D"), testGrace)
	if !errors.Is(err, ErrSessionEnded) || errors.As(err, &ended) {
		t.Fatalf("refresh with B after revoke: err = %v, want plain ErrSessionEnded", err)
	}
}

func TestRefreshExpiredAndRevoked(t *testing.T) {
	ctx := context.Background()
	st := open(t)

	// Expired: backdate both ends so the expires_at > created_at check still holds.
	user := loginUser(t, st, "exp")
	h := uniq("exp")
	s := newSession(t, st, user, "web-1", h)
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET created_at = now() - interval '8 days', expires_at = now() - interval '1 second' WHERE session_id = $1::uuid`, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RefreshSession(ctx, h, uniq("n"), testGrace); !errors.Is(err, ErrSessionEnded) {
		t.Fatalf("expired: err = %v, want ErrSessionEnded", err)
	}

	// Revoked.
	h = uniq("rev")
	s = newSession(t, st, user, "web-2", h)
	if err := st.RevokeSession(ctx, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RefreshSession(ctx, h, uniq("n"), testGrace); !errors.Is(err, ErrSessionEnded) {
		t.Fatalf("revoked: err = %v, want ErrSessionEnded", err)
	}

	// Disabled user, with the session itself untouched.
	user2 := loginUser(t, st, "dis")
	h = uniq("dis")
	s = newSession(t, st, user2, "web-1", h)
	if _, err := st.pgx.Exec(ctx, `UPDATE users SET disabled_at = now() WHERE user_id = $1`, user2); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RefreshSession(ctx, h, uniq("n"), testGrace); !errors.Is(err, ErrSessionEnded) {
		t.Fatalf("disabled user: err = %v, want ErrSessionEnded", err)
	}

	// An unknown token is the same answer.
	if _, err := st.RefreshSession(ctx, uniq("unknown"), uniq("n"), testGrace); !errors.Is(err, ErrSessionEnded) {
		t.Fatalf("unknown token: err = %v, want ErrSessionEnded", err)
	}
}

func TestRevokeSessionIdempotent(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "idem")
	s := newSession(t, st, user, "web-1", uniq("h"))
	if err := st.RevokeSession(ctx, s.ID); err != nil {
		t.Fatal(err)
	}
	first := readRow(t, st, s.ID).revokedAt
	if err := st.RevokeSession(ctx, s.ID); err != nil {
		t.Fatalf("second revoke: %v", err)
	}
	if again := readRow(t, st, s.ID).revokedAt; first == nil || !again.Equal(*first) {
		t.Fatalf("revoked_at moved on the second revoke: %v -> %v", first, again)
	}
}

func TestDisableUserRevokesAll(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "off")
	s1 := newSession(t, st, user, "web-1", uniq("h1"))
	s2 := newSession(t, st, user, "web-2", uniq("h2"))
	bystander := newSession(t, st, loginUser(t, st, "bystander"), "web-1", uniq("h3"))

	ids, err := st.DisableUser(ctx, user)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 || !(ids[0] == s1.ID && ids[1] == s2.ID || ids[0] == s2.ID && ids[1] == s1.ID) {
		t.Fatalf("revoked ids = %v, want %s and %s", ids, s1.ID, s2.ID)
	}
	for _, id := range ids {
		if readRow(t, st, id).revokedAt == nil {
			t.Fatalf("session %s not revoked", id)
		}
	}
	if readRow(t, st, bystander.ID).revokedAt != nil {
		t.Fatal("another user's session was revoked")
	}
	u, err := st.UserForLogin(ctx, user)
	if err != nil || !u.Disabled {
		t.Fatalf("after disable: %+v, %v", u, err)
	}
	// Disabling twice is harmless and has nothing left to kick.
	if ids, err := st.DisableUser(ctx, user); err != nil || len(ids) != 0 {
		t.Fatalf("second disable = %v, %v; want no ids", ids, err)
	}
	if _, err := st.DisableUser(ctx, uniq("nobody")); !errors.Is(err, ErrNoUser) {
		t.Fatalf("unknown user: err = %v, want ErrNoUser", err)
	}
}

func TestDeleteExpiredSessions(t *testing.T) {
	ctx := context.Background()
	st := open(t)
	user := loginUser(t, st, "gc")
	old := newSession(t, st, user, "web-1", uniq("old"))
	live := newSession(t, st, user, "web-2", uniq("live"))
	recent := newSession(t, st, user, "web-3", uniq("recent"))
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET created_at = now() - interval '9 days', expires_at = now() - interval '2 days' WHERE session_id = $1::uuid`, old.ID); err != nil {
		t.Fatal(err)
	}
	// Expired only an hour ago: inside the one-day retention, kept.
	if _, err := st.pgx.Exec(ctx, `UPDATE auth_sessions SET created_at = now() - interval '8 days', expires_at = now() - interval '1 hour' WHERE session_id = $1::uuid`, recent.ID); err != nil {
		t.Fatal(err)
	}
	n, err := st.DeleteExpiredSessions(ctx, 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("deleted %d rows, want 1", n)
	}
	if c := count(t, st, `SELECT count(*) FROM auth_sessions WHERE session_id = ANY($1::uuid[])`, []string{live.ID, recent.ID}); c != 2 {
		t.Fatalf("surviving rows = %d, want 2", c)
	}
}

// TestCreateSessionConcurrentLogins: two logins on one device at the same instant. The device-row
// lock serializes them, so exactly one session stays live instead of both revoking "the others"
// before either insert is visible.
func TestCreateSessionConcurrentLogins(t *testing.T) {
	st := open(t)
	user := loginUser(t, st, "race")
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := st.CreateSession(context.Background(), NewSession{UserID: user, DeviceID: "web-1",
				Platform: "web", RefreshHash: fmt.Sprintf("race-%s-%d", user, i), TTL: time.Hour})
			if err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if n := count(t, st, `SELECT count(*) FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL`, user); n != 1 {
		t.Fatalf("live sessions after 4 concurrent logins = %d, want 1", n)
	}
}
