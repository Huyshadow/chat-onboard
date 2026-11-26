package postgres

import (
	"context"
	"fmt"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
)

// nextEventSeq (ZL-M9) takes the next number of conv's observation_events log. It must run inside
// the write transaction: the UPDATE row-locks the counter until COMMIT, so two writers to one
// conversation take numbers one after the other, and a rollback undoes the increment, which is
// why the log never has a gap. The counter row is its own table so that reaction traffic doesn't
// lock what message sends need. register (identity.go) creates the row, so it exists by now.
func nextEventSeq(ctx context.Context, tx pgx.Tx, conv int64) (int64, error) {
	var seq int64
	err := tx.QueryRow(ctx,
		`UPDATE conv_event_counter SET next_event_seq = next_event_seq + 1
		 WHERE conv_id = $1 RETURNING next_event_seq - 1`, conv).Scan(&seq)
	if err != nil {
		return 0, fmt.Errorf("next event_seq for conv %d: %w", conv, err)
	}
	return seq, nil
}

// appendCreatedEvent (ZL-M9) writes the message_created event of m, in the same transaction as
// the message row, and returns its event_seq. The actor is the sender and client_event_id is the
// client's message id, so the event can be traced back to the SEND that caused it.
func appendCreatedEvent(ctx context.Context, tx pgx.Tx, m chat.NewMessage) (int64, error) {
	seq, err := nextEventSeq(ctx, tx, m.ConvID)
	if err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO observation_events (conv_id, event_seq, kind, message_seq, actor_user, actor_device, client_event_id)
		 VALUES ($1, $2, 'message_created', $3, $4, $5, $6)`,
		m.ConvID, seq, m.ServerID, m.SenderUser, m.SenderDevice, m.ClientMsgID); err != nil {
		return 0, err
	}
	return seq, nil
}
