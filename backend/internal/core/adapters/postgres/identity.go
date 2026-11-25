package postgres

import (
	"context"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// register (ZL-M9) makes sure the sender's user and device rows exist, and refuses a sender that
// was disabled or revoked. It is Append's first statement, because the message insert has a foreign
// key to devices (and, in later ZL-M9 tasks, to the conversation rows), and until RC-27 login is
// the source of users and devices, the first message is the only place that sees a new one.
//
// One statement, three parts:
//   - three data-modifying CTEs insert the user, the device and the conversation, with
//     ON CONFLICT DO NOTHING. A conflict never UPDATEs, so registration can never
//     un-revoke a device or re-enable a user. Two cores registering the same new user (or
//     conversation) at once race on its key; the loser waits for the winner's commit, then does
//     nothing. The order, users before conversations, matches conv_members_admit().
//   - the final SELECT reads disabled_at / revoked_at through LEFT JOINs. Rows inserted by this very
//     statement are invisible to its snapshot and read as NULL, which is right: a row we just
//     created is never disabled.
//   - foreign keys are checked at the END of the statement, after all inserts, so the device may
//     reference the user created by its sibling CTE.
func register(ctx context.Context, tx pgx.Tx, user, device string, conv int64) error {
	var disabledAt, revokedAt *time.Time
	err := tx.QueryRow(ctx, `
		WITH u AS (
		    INSERT INTO users (user_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING
		), d AS (
		    INSERT INTO devices (user_id, device_id) VALUES ($1, $2) ON CONFLICT DO NOTHING
		), c AS (
		    INSERT INTO conversations (conv_id) VALUES ($3) ON CONFLICT DO NOTHING
		)
		SELECT us.disabled_at, dv.revoked_at
		FROM (SELECT 1) AS one
		LEFT JOIN users us   ON us.user_id = $1
		LEFT JOIN devices dv ON dv.user_id = $1 AND dv.device_id = $2`,
		user, device, conv).Scan(&disabledAt, &revokedAt)
	if err != nil {
		return err
	}
	switch {
	case disabledAt != nil:
		return chat.ErrUserDisabled
	case revokedAt != nil:
		return chat.ErrDeviceRevoked
	}
	return nil
}

// RevokeDevice switches one device off: its next Save fails with ErrDeviceRevoked. The first
// revocation time is kept if it is called twice.
func (p *Pool) RevokeDevice(ctx context.Context, user, device string) error {
	_, err := p.pgx.Exec(ctx,
		`UPDATE devices SET revoked_at = COALESCE(revoked_at, now()) WHERE user_id = $1 AND device_id = $2`,
		user, device)
	return err
}

// RegisterDevice is HELLO's registration (v2): it makes sure the user and the device exist (the
// devices trigger gives a new device its queue head in the same statement) and returns the
// device's last_action_id. A disabled user or a revoked device is refused, like a send from it.
// Without this a receive-only device (the CLI) would never be a fan-out target.
func (p *Pool) RegisterDevice(ctx context.Context, user, device string) (lastActionID int64, err error) {
	var disabledAt, revokedAt *time.Time
	err = p.pgx.QueryRow(ctx, `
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
	switch {
	case err != nil:
		return 0, err
	case disabledAt != nil:
		return 0, chat.ErrUserDisabled
	case revokedAt != nil:
		return 0, chat.ErrDeviceRevoked
	}
	// A separate statement: the head the trigger just inserted is invisible to the one above. The
	// upsert also repairs a device whose head is missing (made before the trigger, or lost), so
	// HELLO never fails for it; DO UPDATE with no change is what makes RETURNING see the row.
	err = p.pgx.QueryRow(ctx,
		`INSERT INTO device_queue_head (user_id, device_id) VALUES ($1, $2)
		 ON CONFLICT (user_id, device_id) DO UPDATE SET last_action_id = device_queue_head.last_action_id
		 RETURNING last_action_id`,
		user, device).Scan(&lastActionID)
	return lastActionID, err
}
