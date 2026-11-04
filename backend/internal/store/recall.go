package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// RecallWindow is how long after sending a message its sender may recall it (spec decision 4).
const RecallWindow = 24 * time.Hour

// ErrNotAllowed means a recall broke a rule: not the caller's message, older than
// RecallWindow, already recalled, itself a recall, or no such seq in this conversation. One
// error for all of them, so a refusal doesn't reveal whether seq N exists.
var ErrNotAllowed = errors.New("store: recall not allowed")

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
func lockRecallable(ctx context.Context, tx pgx.Tx, m NewMessage) error {
	var ok bool
	err := tx.QueryRow(ctx,
		`SELECT sender_user = $3 AND kind = 'msg' AND recalled_at IS NULL
		        AND created_at > now() - make_interval(secs => $4)
		   FROM messages WHERE conv_id = $1 AND seq = $2
		    FOR UPDATE`,
		m.ConvID, m.RefSeq, m.SenderUser, RecallWindow.Seconds()).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !ok) {
		return ErrNotAllowed
	}
	return err
}

// blankRecalled empties the original in the recall's transaction (decision 2). Clearing
// media_id is what revokes other members' download access (decision 3): ZL-M3 grants it
// through "a message in your conversation references this file".
func blankRecalled(ctx context.Context, tx pgx.Tx, m NewMessage) error {
	_, err := tx.Exec(ctx,
		`UPDATE messages SET body = '', sealed = NULL, attachment = NULL, media_id = NULL, recalled_at = now()
		  WHERE conv_id = $1 AND seq = $2`, m.ConvID, m.RefSeq)
	return err
}
