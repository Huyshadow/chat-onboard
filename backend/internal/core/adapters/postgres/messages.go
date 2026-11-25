package postgres

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/contract/proto"
	appaudit "github.com/huydang/backend/internal/core/application/audit"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Messages is the Conversation Log: the atomic save and the history reads.
type Messages struct {
	p *Pool
}

// NewMessages returns the Conversation Log over p.
func NewMessages(p *Pool) *Messages { return &Messages{p: p} }

// msgColumns is the one column list scanMessage reads, used by every query that returns
// messages, so a new column is one edit and not a runtime scan error in a forgotten copy.
const msgColumns = `conv_id, server_id, client_msg_id, sender_user, sender_device, body, attachment,
	kind, COALESCE(ref_server_id, 0), recalled_at IS NOT NULL, sealed`

// scanMessage turns one row (in msgColumns order) into the domain Message.
func scanMessage(row pgx.Row) (chat.Message, error) { return scanMessageWith(row) }

// scanMessageWith is scanMessage for a query that selects extra columns after msgColumns (history
// adds the reacts); extra are the Scan destinations for them.
func scanMessageWith(row pgx.Row, extra ...any) (chat.Message, error) {
	var r messageRow
	dest := append([]any{&r.ConvID, &r.ServerID, &r.ClientMsgID, &r.Sender, &r.SenderDevice, &r.Body,
		&r.Attachment, &r.Kind, &r.RefServerID, &r.Recalled, &r.Sealed}, extra...)
	if err := row.Scan(dest...); err != nil {
		return chat.Message{}, err
	}
	return messageFromRow(r)
}

// Save persists one message with the server_id id the caller minted, and one fanout_tasks row
// per device partition in parts, in a single transaction. It returns (message, duplicate, error).
// Any core may call it for any conversation: there is no owner and no sequencer, the Snowflake
// id orders the conversation and the dedupe key makes retries safe. Order matters:
//
//  0. Register (ZL-M9). Make sure the sender's user, device and conversation rows exist, and refuse
//     a disabled user or a revoked device (ErrUserDisabled / ErrDeviceRevoked). It comes before
//     dedupe on purpose: a revoked device retrying a message that already committed must be
//     refused, not handed the old ACK, or a revoked device would keep talking to the server.
//  1. Dedupe. If (user, device, client_msg_id) already exists this is a retry: return the original
//     row with dup=true, so the client gets the server_id of the first time (ACK_BATCH DUP), and
//     write no tasks: the first save's tasks deliver it. The same key in another conversation is
//     ErrIDReused.
//  2. Recall rules (ZL-M4): a recall locks its target and checks it (lockRecallable).
//  3. Insert. Two cores racing the same retry both pass step 1; the unique dedupe index makes the
//     second insert fail, and it answers with the winner's row as a duplicate.
//  4. A recall blanks its target and writes its audit record (ZL-M4, ZL-M7).
//  5. One fanout_tasks row per partition, so the commit also records "this still has to reach
//     these devices". The fan-out worker reads them; nothing is lost if this core dies after
//     COMMIT.
//
// Only after COMMIT returns does the caller ACK. That is "persist before ACK" (§4 detail 3).
func (s *Messages) Save(ctx context.Context, m chat.NewMessage, id int64, parts []int) (chat.Message, bool, error) {
	out, dup, err := s.save(ctx, m, id, parts)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName == "messages_dedupe" {
		// Lost the race of step 3: the other core's row is committed now, read it back.
		return s.findCommitted(ctx, m)
	}
	return out, dup, err
}

func (s *Messages) save(ctx context.Context, m chat.NewMessage, id int64, parts []int) (chat.Message, bool, error) {
	tx, err := s.p.pgx.Begin(ctx)
	if err != nil {
		return chat.Message{}, false, err
	}
	defer tx.Rollback(ctx)

	if err := register(ctx, tx, m.SenderUser, m.SenderDevice, m.ConvID); err != nil {
		return chat.Message{}, false, err
	}
	if existing, found, err := findDuplicate(ctx, tx, m); err != nil || found {
		return existing, found, err
	}
	if m.Kind == proto.KindRecall {
		if err := lockRecallable(ctx, tx, m); errors.Is(err, chat.ErrNotAllowed) {
			// A racing copy of this same recall may have committed while we waited on the
			// lock; this fresh statement sees it, and that is a duplicate ACK, not a refusal.
			if existing, found, derr := findDuplicate(ctx, tx, m); derr != nil || found {
				return existing, found, derr
			}
			return chat.Message{}, false, err
		} else if err != nil {
			return chat.Message{}, false, err
		}
	}

	// media_id is copied out of the attachment into its own column so CanReadMedia can find
	// "messages that reference this file" through an index (ZL-M3).
	var mediaID, refID, attachment any // a nil interface is a NULL column
	if m.Attachment != nil {
		mediaID = m.Attachment.MediaID
	}
	if m.RefServerID > 0 {
		refID = m.RefServerID
	}
	encoded, err := attachmentJSON(m.Attachment)
	if err != nil {
		return chat.Message{}, false, err
	}
	if encoded != nil {
		attachment = encoded
	}
	out, err := scanMessage(tx.QueryRow(ctx,
		`INSERT INTO messages (conv_id, server_id, sender_user, sender_device, client_msg_id, body,
		                       media_id, attachment, kind, ref_server_id, sealed)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
		 RETURNING `+msgColumns,
		m.ConvID, id, m.SenderUser, m.SenderDevice, m.ClientMsgID, m.Body,
		mediaID, attachment, storedKind(m.Kind), refID, m.Sealed))
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName == "messages_recall_once" {
		return chat.Message{}, false, chat.ErrNotAllowed
	}
	if err != nil {
		return chat.Message{}, false, err
	}
	if m.Kind == proto.KindRecall {
		if err := blankRecalled(ctx, tx, m); err != nil {
			return chat.Message{}, false, err
		}
		// ZL-M7 A8: the recall's audit record commits or rolls back with the recall.
		if err := appendAudit(ctx, tx, appaudit.Event{ActorUser: m.SenderUser, ActorDevice: m.SenderDevice,
			Action: "message.recall", Object: recallObject(m.ConvID, m.RefServerID), Outcome: "allow"}); err != nil {
			return chat.Message{}, false, err
		}
	}
	if len(parts) > 0 {
		if _, err := tx.Exec(ctx,
			`INSERT INTO fanout_tasks (part, conv_id, server_id, kind)
			 SELECT p, $2, $3, 'msg' FROM unnest($1::int[]) AS p`,
			parts, m.ConvID, id); err != nil {
			return chat.Message{}, false, err
		}
	}
	return out, false, tx.Commit(ctx)
}

// findCommitted reads back the committed row of a retry that lost the insert race in Save.
func (s *Messages) findCommitted(ctx context.Context, m chat.NewMessage) (chat.Message, bool, error) {
	tx, err := s.p.pgx.Begin(ctx)
	if err != nil {
		return chat.Message{}, false, err
	}
	defer tx.Rollback(ctx)
	existing, found, err := findDuplicate(ctx, tx, m)
	if err == nil && !found {
		err = errors.New("postgres: dedupe conflict but no committed row")
	}
	return existing, found, err
}

// findDuplicate looks up an earlier message with the same (sender_user, sender_device,
// client_msg_id) inside tx, so a retry gets the original back. The same key already used in a
// different conversation is ErrIDReused.
func findDuplicate(ctx context.Context, tx pgx.Tx, m chat.NewMessage) (chat.Message, bool, error) {
	existing, err := scanMessage(tx.QueryRow(ctx,
		`SELECT `+msgColumns+` FROM messages
		 WHERE sender_user = $1 AND sender_device = $2 AND client_msg_id = $3`,
		m.SenderUser, m.SenderDevice, m.ClientMsgID))
	if errors.Is(err, pgx.ErrNoRows) {
		return chat.Message{}, false, nil
	}
	if err != nil {
		return chat.Message{}, false, err
	}
	if existing.ConvID != m.ConvID {
		return chat.Message{}, false, chat.ErrIDReused
	}
	return existing, true, nil
}
