package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// RecallWindow is how long after sending a message its sender may recall it (spec decision 4).
const RecallWindow = 24 * time.Hour

// kindMsg is how a normal message is stored. On the wire it is "" (omitted).
const kindMsg = "msg"

// storedKind maps the wire kind to the column value.
func storedKind(k string) string {
	if k == "" {
		return kindMsg
	}
	return k
}

// lockRecallable locks the message a recall points at and checks the recall rules in the same
// statement (decision 7). FOR UPDATE makes two concurrent recalls of one message take turns:
// the second one waits, then sees recalled_at and is refused. The 24h test uses the database
// clock, so cores with skewed clocks agree.
func lockRecallable(ctx context.Context, tx pgx.Tx, m chat.NewMessage) error {
	var ok bool
	err := tx.QueryRow(ctx,
		`SELECT sender_user = $3 AND kind = 'msg' AND recalled_at IS NULL
		        AND created_at > now() - make_interval(secs => $4)
		   FROM messages WHERE conv_id = $1 AND server_id = $2
		    FOR UPDATE`,
		m.ConvID, m.RefServerID, m.SenderUser, RecallWindow.Seconds()).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !ok) {
		return chat.ErrNotAllowed
	}
	return err
}

// blankRecalled empties the original in the recall's transaction (decision 2). Clearing
// media_id is what revokes other members' download access (decision 3): ZL-M3 grants it
// through "a message in your conversation references this file".
func blankRecalled(ctx context.Context, tx pgx.Tx, m chat.NewMessage) error {
	_, err := tx.Exec(ctx,
		`UPDATE messages SET body = '', sealed = NULL, attachment = NULL, media_id = NULL, recalled_at = now()
		  WHERE conv_id = $1 AND server_id = $2`, m.ConvID, m.RefServerID)
	if err != nil {
		return err
	}
	// MR-1: a recalled message loses its reacts (the revision stays, so no client's copy goes back).
	_, err = tx.Exec(ctx, `DELETE FROM message_reactions WHERE conv_id = $1 AND server_id = $2`, m.ConvID, m.RefServerID)
	return err
}
