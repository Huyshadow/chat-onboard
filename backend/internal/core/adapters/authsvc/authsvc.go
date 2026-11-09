package authsvc

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/huydang/backend/internal/core/adapters/postgres"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/httpx"
	"github.com/redis/go-redis/v9"
)

// Defaults (spec "Decisions"). The access token is short so a stolen one dies quickly; the session
// is 7 days from login and rotation never extends it; the grace window is how long a client that
// lost a refresh response may present the old token again before it counts as reuse.
const (
	DefaultAccessTTL  = 15 * time.Minute
	DefaultSessionTTL = 168 * time.Hour
	DefaultGrace      = 30 * time.Second
)

const (
	// maxBody bounds every request body. A login or refresh is a few hundred bytes; the cap also
	// keeps a huge "password" from being read into memory and fed to Argon2.
	maxBody = 4 << 10
	// maxDeviceID keeps device ids short enough for their column, headers and log lines.
	maxDeviceID = 128
	// maxFailures failed logins per login name within failWindow lock the name out (spec 1.5).
	maxFailures = 5
	failWindow  = 60 * time.Second
	// cleanupEvery and cleanupKeep: the hourly sweep deletes sessions that expired over a day ago.
	cleanupEvery = time.Hour
	cleanupKeep  = 24 * time.Hour
)

// Config wires a Service. Zero durations take the defaults; Now defaults to time.Now.
//
// Now only drives JWT iat/exp and logout's age check. The store owns its own clock (the database's
// now()) for session expiry and the refresh grace window, so the two cannot disagree about when a
// session ends.
type Config struct {
	Store                        *postgres.Pool
	Redis                        *redis.Client
	Secret                       []byte
	Now                          func() time.Time
	AccessTTL, SessionTTL, Grace time.Duration
}

// Service is the login service: /auth/login, /auth/refresh, /auth/logout.
type Service struct {
	cfg   Config
	argon chan struct{} // counting semaphore: one slot per concurrent Argon2 derivation
}

// warm makes sure the dummy hash behind auth.DummyVerify exists before the first unknown-user
// login. Without it that login would pay for creating the hash on top of the derivation and be
// measurably slower than a wrong password, which is the timing difference DummyVerify exists to hide.
var warm sync.Once

// New builds a Service. It panics on an AccessTTL above DefaultAccessTTL: the CS refuses a revoked
// session for RevokedTTL (DefaultAccessTTL plus a minute), so a longer access token could outlive
// its own deny key. That is a programming error, not a runtime condition.
func New(cfg Config) *Service {
	if cfg.AccessTTL == 0 {
		cfg.AccessTTL = DefaultAccessTTL
	}
	if cfg.SessionTTL == 0 {
		cfg.SessionTTL = DefaultSessionTTL
	}
	if cfg.Grace == 0 {
		cfg.Grace = DefaultGrace
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.AccessTTL+time.Minute > RevokedTTL {
		panic(fmt.Sprintf("authsvc: AccessTTL %v is longer than the revoked-session key covers (%v)", cfg.AccessTTL, RevokedTTL))
	}
	warm.Do(func() { auth.DummyVerify("") })
	// Each derivation holds ~19 MiB, so concurrent logins are capped instead of left to exhaust memory.
	return &Service{cfg: cfg, argon: make(chan struct{}, max(2, runtime.GOMAXPROCS(0)))}
}

// acquire takes a derivation slot, or gives up when ctx ends (the client went away).
func (s *Service) acquire(ctx context.Context) error {
	select {
	case s.argon <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Service) release() { <-s.argon }

// TokenResponse is what login and refresh return. Durations are relative seconds: clients schedule
// from their own clock and never compare absolute server times.
type TokenResponse struct {
	AccessToken      string `json:"access_token"`
	AccessExpiresIn  int    `json:"access_expires_in"`
	RefreshToken     string `json:"refresh_token"`
	SessionExpiresIn int    `json:"session_expires_in"`
	User             struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
	} `json:"user"`
}

// Handler routes the three endpoints. The method is part of the pattern, so anything else gets 405.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /auth/login", s.login)
	mux.HandleFunc("POST /auth/refresh", s.refresh)
	mux.HandleFunc("POST /auth/logout", s.logout)
	return mux
}

// fail writes {"error": code}. Bodies carry only the code, so wrong-password and unknown-user
// answers are byte-identical.
func fail(w http.ResponseWriter, status int, code string) {
	httpx.WriteJSON(w, status, map[string]string{"error": code})
}

// internalErr logs the cause (never request secrets) and answers a generic 500; clients treat 5xx
// as transient, never as a sign-out.
func internalErr(w http.ResponseWriter, what string, err error) {
	slog.Error("auth: "+what, "err", err)
	fail(w, http.StatusInternalServerError, "internal")
}

// decode reads a JSON body of at most maxBody bytes. Unknown fields are allowed so a newer client
// does not break against an older server.
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		fail(w, http.StatusBadRequest, "bad_request")
		return false
	}
	return true
}

type loginReq struct {
	Login    string `json:"login"`
	Password string `json:"password"`
	DeviceID string `json:"device_id"`
	Platform string `json:"platform"`
}

func validDevice(id string) bool {
	if id == "" || len(id) > maxDeviceID || !utf8.ValidString(id) {
		return false
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func validPlatform(p string) bool { return p == "web" || p == "electron" || p == "cli" }

// failKey is the per-login failure counter.
func failKey(login string) string { return "auth:fail:" + login }

// reserve is the rate limiter's one atomic step: it counts this attempt BEFORE the password is
// checked and returns the new count and the key's remaining TTL in milliseconds. The 60 s window
// starts only when the counter is created (INCR returning 1), and never moves afterwards: extending
// it on every attempt would let an attacker's own guesses keep a login locked. A counter that
// exists without any expiry (a crash between two commands, a hand-made key) is given one here, so
// it cannot lock the login for good. One script, not INCR then EXPIRE, so no interleaving or crash
// can separate the count from its TTL.
//
// Counting first is what makes the limit hold under concurrency. Read-check-verify-then-count would
// let N parallel wrong guesses all pass the check before the first failure was recorded; the Argon2
// semaphore only queues them. Here the 6th concurrent attempt is already over the limit when it
// arrives, and is rejected without any Argon2 work.
var reserve = redis.NewScript(`
local n = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if n == 1 or ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1]) * 1000
end
return {n, ttl}`)

// release gives a reservation back after a correct password, so successful logins do not count as
// failures. It only decrements: the TTL is neither extended nor recreated, and a counter that
// reaches zero is deleted. (If the key expired in between, DECR makes a TTL-less -1 that the same
// script deletes.)
var release = redis.NewScript(`
local n = redis.call('DECR', KEYS[1])
if n <= 0 then redis.call('DEL', KEYS[1]) end
return n`)

// redisWriteTimeout bounds the Redis writes that must finish even if the client has gone away.
const redisWriteTimeout = 2 * time.Second

// detached returns a context for a security-relevant Redis write: it keeps the request's values
// but not its cancellation, with a short deadline of its own. The revocation is already committed
// in Postgres when Announce runs; if a disconnecting client could abort it, the deny key would
// never be written and the kick never sent, leaving the revoked session's access token usable for
// up to 15 minutes. The attempt counter's reserve and release use it for the same reason: a
// half-applied count would be a free guess or a stuck lockout.
func detached(parent context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(parent), redisWriteTimeout)
}

// announce is Announce on a detached context (see detached).
func (s *Service) announce(parent context.Context, sid string) error {
	ctx, cancel := detached(parent)
	defer cancel()
	return Announce(ctx, s.cfg.Redis, sid)
}

// reserveAttempt counts one login attempt for login and reports whether it is over the limit and,
// if so, how many seconds to wait. Redis being unreachable is an error: the limiter fails closed
// (the caller answers 503) rather than letting unlimited guesses through.
func (s *Service) reserveAttempt(parent context.Context, login string) (over bool, retry int, err error) {
	ctx, cancel := detached(parent)
	defer cancel()
	res, err := reserve.Run(ctx, s.cfg.Redis, []string{failKey(login)}, int(failWindow.Seconds())).Int64Slice()
	if err != nil {
		return false, 0, err
	}
	if len(res) != 2 {
		return false, 0, fmt.Errorf("authsvc: reserve script returned %v", res)
	}
	if res[0] <= maxFailures {
		return false, 0, nil
	}
	ms := time.Duration(res[1]) * time.Millisecond
	return true, max(1, int((ms+time.Second-1)/time.Second)), nil
}

// releaseAttempt undoes a reservation for an attempt that was not a failed guess: a correct
// password, or an error on our side before the password was judged.
func (s *Service) releaseAttempt(parent context.Context, login string) {
	ctx, cancel := detached(parent)
	defer cancel()
	if err := release.Run(ctx, s.cfg.Redis, []string{failKey(login)}).Err(); err != nil {
		slog.Error("auth: release login attempt", "err", err)
	}
}

// verify checks pw against hash on one of the derivation slots. A user who is unknown, disabled
// or has no password runs auth.DummyVerify instead, so those cases cost the same as a wrong
// password and the response time does not reveal which logins exist.
func (s *Service) verify(ctx context.Context, hash string, real bool, pw string) (bool, error) {
	if err := s.acquire(ctx); err != nil {
		return false, err
	}
	defer s.release()
	if !real {
		auth.DummyVerify(pw)
		return false, nil
	}
	return auth.VerifyPassword(hash, pw), nil
}

// login: normalize -> reserve an attempt (429 if over the limit) -> look up -> verify (dummy for
// unknown/disabled) -> keep the reservation on failure, release it on success -> create the session. A login name that cannot be valid is plain invalid_credentials
// without a derivation: the name format is public, and no such account can exist.
func (s *Service) login(w http.ResponseWriter, r *http.Request) {
	var req loginReq
	if !decode(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.Login) == "" || req.Password == "" || !validDevice(req.DeviceID) || !validPlatform(req.Platform) {
		fail(w, http.StatusBadRequest, "bad_request")
		return
	}
	login, err := auth.NormalizeLogin(req.Login)
	if err != nil {
		fail(w, http.StatusUnauthorized, "invalid_credentials")
		return
	}
	ctx := r.Context()
	over, retry, err := s.reserveAttempt(ctx, login)
	if err != nil {
		slog.Error("auth: rate limiter unavailable", "err", err)
		fail(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	if over {
		w.Header().Set("Retry-After", strconv.Itoa(retry))
		fail(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	// From here the attempt is reserved. It stays counted only if the password turns out wrong;
	// every other way out gives it back.
	u, err := s.cfg.Store.UserForLogin(ctx, login)
	if err != nil && !errors.Is(err, postgres.ErrNoUser) {
		s.releaseAttempt(ctx, login)
		internalErr(w, "look up user", err)
		return
	}
	real := err == nil && !u.Disabled && u.PasswordHash != ""
	ok, err := s.verify(ctx, u.PasswordHash, real, req.Password)
	if err != nil {
		s.releaseAttempt(ctx, login) // the client went away while waiting for a slot
		fail(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	if !ok {
		fail(w, http.StatusUnauthorized, "invalid_credentials")
		return
	}
	s.releaseAttempt(ctx, login)
	refresh, hash, err := newRefreshToken()
	if err != nil {
		internalErr(w, "generate refresh token", err)
		return
	}
	sess, err := s.cfg.Store.CreateSession(ctx, postgres.NewSession{
		UserID: u.ID, DeviceID: req.DeviceID, Platform: req.Platform, RefreshHash: hash, TTL: s.cfg.SessionTTL})
	if errors.Is(err, chat.ErrDeviceRevoked) {
		fail(w, http.StatusForbidden, "device_revoked")
		return
	}
	if err != nil {
		internalErr(w, "create session", err)
		return
	}
	s.respond(w, sess, refresh, int(s.cfg.SessionTTL.Seconds()))
}

// newRefreshToken returns 32 random bytes as unpadded base64url, and the sha256 hex the store
// keeps. The raw token exists only in this response.
func newRefreshToken() (token, hash string, err error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", "", err
	}
	token = base64.RawURLEncoding.EncodeToString(b)
	return token, hashToken(token), nil
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// respond mints the access token and writes the TokenResponse. The access token ends at
// min(now + AccessTTL, session expiry): it must never outlive the session it belongs to.
// sessionIn is the session's remaining lifetime in seconds, relative to now.
func (s *Service) respond(w http.ResponseWriter, sess postgres.Session, refresh string, sessionIn int) {
	now := s.cfg.Now()
	exp := now.Add(s.cfg.AccessTTL)
	if sess.ExpiresAt.Before(exp) {
		exp = sess.ExpiresAt
	}
	var tr TokenResponse
	tr.AccessToken = auth.Mint(s.cfg.Secret, auth.Claims{Sub: sess.UserID, Dev: sess.DeviceID, Sid: sess.ID,
		Iss: auth.Issuer, Aud: auth.Audience, Iat: now.Unix(), Exp: exp.Unix()})
	tr.AccessExpiresIn = max(0, int(exp.Sub(now).Round(time.Second)/time.Second))
	tr.RefreshToken = refresh
	tr.SessionExpiresIn = max(0, sessionIn)
	tr.User.ID, tr.User.DisplayName = sess.UserID, sess.DisplayName
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, tr)
}

// refresh rotates the refresh token (spec 1.3). Reuse after the grace window revokes the session
// in the store; here it is announced so open connections close. If the announce fails the answer
// is still 401: the session is over in Postgres and the client must sign in again; the failure is
// logged for the operator and the access token's own expiry is the backstop.
func (s *Service) refresh(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RefreshToken string `json:"refresh_token"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.RefreshToken == "" {
		fail(w, http.StatusBadRequest, "bad_request")
		return
	}
	next, nextHash, err := newRefreshToken()
	if err != nil {
		internalErr(w, "generate refresh token", err)
		return
	}
	ctx := r.Context()
	sess, err := s.cfg.Store.RefreshSession(ctx, hashToken(req.RefreshToken), nextHash, s.cfg.Grace)
	var reuse *postgres.SessionEndedError
	switch {
	case errors.As(err, &reuse):
		slog.Warn("auth: refresh token reuse, session revoked", "sid", reuse.SessionID)
		if aerr := s.announce(ctx, reuse.SessionID); aerr != nil {
			slog.Error("auth: announce reuse revocation", "sid", reuse.SessionID, "err", aerr)
		}
		fail(w, http.StatusUnauthorized, "session_ended")
		return
	case errors.Is(err, postgres.ErrSessionEnded):
		fail(w, http.StatusUnauthorized, "session_ended")
		return
	case err != nil:
		internalErr(w, "refresh session", err)
		return
	}
	s.respond(w, sess, next, int(sess.ExpiresAt.Sub(s.cfg.Now()).Round(time.Second)/time.Second))
}

// logout ends the session named by the Bearer token's sid. An expired access token is accepted
// (VerifyForLogout, up to SessionTTL old) so a user can always sign out. Any token that cannot
// name a session (bad signature, too old, no sid, not a uuid) is session_ended. Logout is
// idempotent, and it announces every time: if a previous call revoked the row but failed to reach
// Redis, the client's retry completes the kick. A failed announce is a 503 for exactly that reason.
func (s *Service) logout(w http.ResponseWriter, r *http.Request) {
	c, err := auth.VerifyForLogout(s.cfg.Secret, auth.Bearer(r), s.cfg.Now(), s.cfg.SessionTTL)
	if err != nil || c.Sid == "" {
		fail(w, http.StatusUnauthorized, "session_ended")
		return
	}
	if !isUUID(c.Sid) {
		fail(w, http.StatusUnauthorized, "session_ended")
		return
	}
	ctx := r.Context()
	if err := s.cfg.Store.RevokeSession(ctx, c.Sid); err != nil {
		internalErr(w, "revoke session", err)
		return
	}
	if err := s.announce(ctx, c.Sid); err != nil {
		slog.Error("auth: announce logout", "sid", c.Sid, "err", err)
		fail(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// isUUID reports whether s has the 8-4-4-4-12 hex shape of the session ids Postgres generates. The
// store casts the id with ::uuid, so a malformed one would be a 500 instead of session_ended.
// Checked by hand rather than with a UUID library to keep this package's imports minimal.
func isUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case i == 8 || i == 13 || i == 18 || i == 23:
			if c != '-' {
				return false
			}
		case c >= '0' && c <= '9', c >= 'a' && c <= 'f', c >= 'A' && c <= 'F':
		default:
			return false
		}
	}
	return true
}

// Cleanup deletes sessions that expired more than a day ago, once at start and then hourly, until
// ctx ends (spec 1.6). It is housekeeping: failures are logged and retried on the next tick.
func (s *Service) Cleanup(ctx context.Context) {
	run := func() {
		n, err := s.cfg.Store.DeleteExpiredSessions(ctx, cleanupKeep)
		switch {
		case err != nil && ctx.Err() == nil:
			slog.Error("auth: delete expired sessions", "err", err)
		case n > 0:
			slog.Info("auth: deleted expired sessions", "count", n)
		}
	}
	run()
	t := time.NewTicker(cleanupEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			run()
		}
	}
}
