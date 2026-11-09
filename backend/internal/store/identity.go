package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// ErrUserDisabled and ErrDeviceRevoked (ZL-M9) mean the sender's account or device was switched
// off. Both are final: the router answers 403 and a v1 client drops the message.
var (
	ErrUserDisabled  = errors.New("store: user disabled")
	ErrDeviceRevoked = errors.New("store: device revoked")
)

// register (ZL-M9) makes sure the sender's user and device rows exist, and refuses a sender that
// was disabled or revoked. It is Append's first statement, because the message insert has a foreign
// key to devices (and, in later ZL-M9 tasks, to the conversation rows), and until RC-27 login is
// the source of users and devices, the first message is the only place that sees a new one.
//
// One statement, three parts:
//   - two data-modifying CTEs insert the user, then the device, with ON CONFLICT DO NOTHING. A
//     conflict never UPDATEs, so registration can never un-revoke a device or re-enable a user.
//     Two cores registering the same new user at once race on the users key; the loser waits for
//     the winner's commit, then does nothing.
//   - the final SELECT reads disabled_at / revoked_at through LEFT JOINs. Rows inserted by this very
//     statement are invisible to its snapshot and read as NULL, which is right: a row we just
//     created is never disabled.
//   - the devices foreign key is checked at the END of the statement, after both inserts, so
//     the device may reference the user created by its sibling CTE.
//
// conv is unused until a later ZL-M9 task registers the conversation and its event counter in
// this same statement; callers pass it now so they do not change then.
func register(ctx context.Context, tx pgx.Tx, user, device string, conv int64) error {
	var disabledAt, revokedAt *time.Time
	err := tx.QueryRow(ctx, `
		WITH u AS (
		    INSERT INTO users (user_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING
		), d AS (
		    INSERT INTO devices (user_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING
		)
		SELECT us.disabled_at, dv.revoked_at
		FROM (SELECT 1) AS one
		LEFT JOIN users us   ON us.user_id = $1
		LEFT JOIN devices dv ON dv.user_id = $1 AND dv.device_id = $2`,
		user, device).Scan(&disabledAt, &revokedAt)
	if err != nil {
		return err
	}
	switch {
	case disabledAt != nil:
		return ErrUserDisabled
	case revokedAt != nil:
		return ErrDeviceRevoked
	}
	return nil
}

// RevokeDevice switches one device off: its next Append fails with ErrDeviceRevoked. The first
// revocation time is kept if it is called twice.
func (s *Store) RevokeDevice(ctx context.Context, user, device string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE devices SET revoked_at = COALESCE(revoked_at, now()) WHERE user_id = $1 AND device_id = $2`,
		user, device)
	return err
}

// DisableUser switches a whole account off: every device's next Append fails with ErrUserDisabled.
func (s *Store) DisableUser(ctx context.Context, user string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE users SET disabled_at = COALESCE(disabled_at, now()) WHERE user_id = $1`, user)
	return err
}
