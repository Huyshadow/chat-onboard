package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/huydang/backend/internal/domain/chat"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Auth-login errors. ErrSessionEnded is the one answer for an expired, revoked, reused, unknown or
// disabled-user refresh, so a caller cannot tell a guessed token from a dead one.
var (
	ErrUserExists   = errors.New("store: user already exists")
	ErrNoUser       = errors.New("store: no such user")
	ErrSessionEnded = errors.New("store: session ended")
)

// SessionEndedError is ErrSessionEnded for the one case that has a side effect the caller must
// announce: a refresh token presented after its grace window revoked the session (spec §1.3 case
// 3). SessionID is the revoked session, which the auth service publishes as a kick. errors.Is
// still matches ErrSessionEnded.
type SessionEndedError struct{ SessionID string }

func (e *SessionEndedError) Error() string { return "store: session ended (refresh token reuse)" }
func (e *SessionEndedError) Unwrap() error { return ErrSessionEnded }

// pgUniqueViolation is the SQLSTATE of a UNIQUE or PRIMARY KEY conflict.
const pgUniqueViolation = "23505"

// LoginUser is what the login handler needs to check a password: the stored PHC hash and whether
// the account is switched off.
type LoginUser struct {
	ID, DisplayName, PasswordHash string
	Disabled                      bool
}

// NewSession is a login. RefreshHash is sha256(refresh token) in hex: the store never sees the
// raw token. TTL is the absolute lifetime from now; rotation never extends it.
type NewSession struct {
	UserID, DeviceID, Platform, RefreshHash string
	TTL                                     time.Duration
}

// Session is the part of an auth_sessions row the service needs to mint an access token.
type Session struct {
	ID, UserID, DisplayName, DeviceID string
	ExpiresAt                         time.Time
}

// secs turns a duration into the float seconds make_interval(secs => ...) takes. Durations are
// computed inside Postgres so every expiry and grace check uses the one database clock.
func secs(d time.Duration) float64 { return d.Seconds() }

// CreateUser gives an account a login. login must already be normalized (auth.NormalizeLogin) and
// becomes both user_id and login_name_norm.
//
// Every database already holds login-less users: the seed (alice, bob) and anything Append
// auto-registered or the backfill created. Those rows have login_name_norm and password_hash NULL
// (the two are set together), so CreateUser claims such a row by filling in the login fields and
// the display name. The DO UPDATE is guarded by login_name_norm IS NULL: a user that already has
// a login is never overwritten, which shows as zero affected rows and ErrUserExists. A login
// already held by a different user_id hits the unique index (23505) and is ErrUserExists too.
func (p *Pool) CreateUser(ctx context.Context, login, display, passwordHash string) error {
	tag, err := p.pgx.Exec(ctx, `
		INSERT INTO users (user_id, display_name, login_name_norm, password_hash)
		VALUES ($1, $2, $1, $3)
		ON CONFLICT (user_id) DO UPDATE
		SET display_name = EXCLUDED.display_name,
		    login_name_norm = EXCLUDED.login_name_norm,
		    password_hash = EXCLUDED.password_hash
		WHERE users.login_name_norm IS NULL`, login, display, passwordHash)
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == pgUniqueViolation {
		return ErrUserExists
	}
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrUserExists
	}
	return nil
}

// UserForLogin finds an account by its normalized login name, disabled or not: the caller decides
// what a disabled account means (the login handler runs a dummy password check for it).
func (p *Pool) UserForLogin(ctx context.Context, login string) (LoginUser, error) {
	var u LoginUser
	err := p.pgx.QueryRow(ctx, `
		SELECT user_id, display_name, password_hash, disabled_at IS NOT NULL
		FROM users WHERE login_name_norm = $1`, login).
		Scan(&u.ID, &u.DisplayName, &u.PasswordHash, &u.Disabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return LoginUser{}, ErrNoUser
	}
	return u, err
}

// DisableUser switches a whole account off, in one transaction: every device's next Append fails
// with ErrUserDisabled, and every live session is revoked. It returns the ids it revoked so the
// caller can publish a kick for each; a second call returns none. user is the user_id, which for
// an account made by CreateUser equals its normalized login. An unknown user is ErrNoUser.
func (p *Pool) DisableUser(ctx context.Context, user string) ([]string, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx,
		`UPDATE users SET disabled_at = COALESCE(disabled_at, now()) WHERE user_id = $1`, user)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, ErrNoUser
	}
	rows, err := tx.Query(ctx, `
		UPDATE auth_sessions SET revoked_at = now()
		WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
		RETURNING session_id::text`, user)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	return ids, tx.Commit(ctx)
}

// EnableUser is the operator's undo for DisableUser: it clears disabled_at so the account can log
// in and send again. The sessions DisableUser revoked stay revoked on purpose: re-enabling is a
// decision about the account, and a stolen refresh token must not come back to life with it. The
// user has to log in again. Enabling an enabled user is a no-op; an unknown user is ErrNoUser.
func (p *Pool) EnableUser(ctx context.Context, user string) error {
	tag, err := p.pgx.Exec(ctx, `UPDATE users SET disabled_at = NULL WHERE user_id = $1`, user)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNoUser
	}
	return nil
}

// CreateSession is login's database half, in one transaction: upsert the device (a conflict never
// un-revokes it), refuse a revoked device, revoke the user+device's other live sessions, insert
// the new one. One live session per device means a second login on the same browser replaces the
// first instead of leaving a refresh token behind.
//
// The device row is locked FOR NO KEY UPDATE so two logins on the same device serialize: without
// the lock both could revoke "the others" before either insert is visible and leave two live
// sessions. That lock level does not block the foreign-key checks of concurrent Appends.
func (p *Pool) CreateSession(ctx context.Context, n NewSession) (Session, error) {
	platform := n.Platform
	if platform == "" {
		platform = "unknown"
	}
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return Session{}, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `
		INSERT INTO devices (user_id, device_id, platform) VALUES ($1, $2, $3)
		ON CONFLICT DO NOTHING`, n.UserID, n.DeviceID, platform); err != nil {
		return Session{}, err
	}
	var revokedAt *time.Time
	if err := tx.QueryRow(ctx, `
		SELECT revoked_at FROM devices WHERE user_id = $1 AND device_id = $2 FOR NO KEY UPDATE`,
		n.UserID, n.DeviceID).Scan(&revokedAt); err != nil {
		return Session{}, err
	}
	if revokedAt != nil {
		return Session{}, chat.ErrDeviceRevoked
	}
	if _, err := tx.Exec(ctx, `
		UPDATE auth_sessions SET revoked_at = now()
		WHERE user_id = $1 AND device_id = $2 AND revoked_at IS NULL`, n.UserID, n.DeviceID); err != nil {
		return Session{}, err
	}
	var out Session
	err = tx.QueryRow(ctx, `
		WITH ins AS (
		    INSERT INTO auth_sessions (session_id, user_id, device_id, refresh_token_hash, expires_at)
		    VALUES (gen_random_uuid(), $1, $2, $3, now() + make_interval(secs => $4))
		    RETURNING session_id, user_id, device_id, expires_at
		)
		SELECT ins.session_id::text, ins.user_id, u.display_name, ins.device_id, ins.expires_at
		FROM ins JOIN users u ON u.user_id = ins.user_id`,
		n.UserID, n.DeviceID, n.RefreshHash, secs(n.TTL)).
		Scan(&out.ID, &out.UserID, &out.DisplayName, &out.DeviceID, &out.ExpiresAt)
	if err != nil {
		return Session{}, err
	}
	return out, tx.Commit(ctx)
}

// RefreshSession rotates a refresh token (spec §1.3). It receives sha256 hashes only. In one
// transaction it locks the session row that holds presentedHash as its current or previous token
// and decides:
//
//   - the session is revoked, expired, or its user disabled: ErrSessionEnded (case 4).
//   - presentedHash is the current token: rotate (case 1).
//   - presentedHash is the previous token and the last rotation was within grace: the client lost
//     the response, so rotate again (case 2). The token from the lost response dies.
//   - presentedHash is the previous token after grace: someone replayed a stolen or stale token.
//     Revoke the session, commit that, and return *SessionEndedError so the caller can kick (case 3).
//
// Both rotations keep previous_token_hash equal to the token the client presented, but only case 1
// stamps rotated_at = now(). A grace replay leaves it alone so the window stays anchored to the
// real rotation: if replays moved it, whoever held a stolen previous token could keep the window
// open forever, and the legitimate holder of the newest token would just get ErrSessionEnded
// instead of tripping reuse detection. After grace from the original rotation the old token is
// reuse and revokes the session. expires_at is never touched: a session is 7 days from login,
// however often it refreshes. The grace test runs on the database clock, like every other time in
// this file.
func (p *Pool) RefreshSession(ctx context.Context, presentedHash, newHash string, grace time.Duration) (Session, error) {
	tx, err := p.pgx.Begin(ctx)
	if err != nil {
		return Session{}, err
	}
	defer tx.Rollback(ctx)

	var (
		out              Session
		current          string
		revoked, userOff bool
		expired, inGrace bool
	)
	err = tx.QueryRow(ctx, `
		SELECT s.session_id::text, s.user_id, u.display_name, s.device_id, s.expires_at,
		       s.refresh_token_hash,
		       s.revoked_at IS NOT NULL,
		       s.expires_at <= now(),
		       u.disabled_at IS NOT NULL,
		       COALESCE(now() - s.rotated_at <= make_interval(secs => $2), false)
		FROM auth_sessions s JOIN users u ON u.user_id = s.user_id
		WHERE s.refresh_token_hash = $1 OR s.previous_token_hash = $1
		LIMIT 1
		FOR UPDATE OF s`, presentedHash, secs(grace)).
		Scan(&out.ID, &out.UserID, &out.DisplayName, &out.DeviceID, &out.ExpiresAt,
			&current, &revoked, &expired, &userOff, &inGrace)
	if errors.Is(err, pgx.ErrNoRows) {
		return Session{}, ErrSessionEnded
	}
	if err != nil {
		return Session{}, err
	}
	if revoked || expired || userOff {
		return Session{}, ErrSessionEnded
	}
	if current != presentedHash && !inGrace {
		if _, err := tx.Exec(ctx,
			`UPDATE auth_sessions SET revoked_at = now() WHERE session_id = $1::uuid`, out.ID); err != nil {
			return Session{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return Session{}, err
		}
		return Session{}, &SessionEndedError{SessionID: out.ID}
	}
	if _, err := tx.Exec(ctx, `
		UPDATE auth_sessions
		SET previous_token_hash = $2, refresh_token_hash = $3,
		    rotated_at = CASE WHEN refresh_token_hash = $2 THEN now() ELSE rotated_at END
		WHERE session_id = $1::uuid`, out.ID, presentedHash, newHash); err != nil {
		return Session{}, err
	}
	return out, tx.Commit(ctx)
}

// RevokeSession ends one session (logout). It is idempotent: the first revocation time is kept,
// and a session that does not exist is not an error.
func (p *Pool) RevokeSession(ctx context.Context, sessionID string) error {
	_, err := p.pgx.Exec(ctx,
		`UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE session_id = $1::uuid`,
		sessionID)
	return err
}

// DeleteExpiredSessions removes sessions that expired more than olderThan ago and returns how many.
// The retention keeps a just-expired row long enough for refresh to answer "ended" rather than
// "unknown"; both are 401 session_ended to the client, so this is housekeeping only.
func (p *Pool) DeleteExpiredSessions(ctx context.Context, olderThan time.Duration) (int64, error) {
	tag, err := p.pgx.Exec(ctx,
		`DELETE FROM auth_sessions WHERE expires_at < now() - make_interval(secs => $1)`, secs(olderThan))
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
