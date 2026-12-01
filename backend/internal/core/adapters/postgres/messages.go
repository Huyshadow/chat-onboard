package postgres

import (
	"bytes"
	"context"
	"errors"
	"strconv"

	"github.com/google/uuid"
	"github.com/huydang/backend/internal/contract/proto"
	appaudit "github.com/huydang/backend/internal/core/application/audit"
	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// OutboxChannel is the LISTEN/NOTIFY channel that announces new outbox rows.
const OutboxChannel = "outbox"

// Messages is the Conversation Log: the atomic append and the reads the Sequencer needs.
type Messages struct {
	p *Pool

	// SkipNotify leaves out Append's pg_notify. Running cores set it: they poll the durable
	// outbox (the sweeper). Every notifying commit otherwise takes
	// Postgres' global notification-queue lock; the default retains the LISTEN/NOTIFY lab.
	SkipNotify bool

	// beforeCommit, when set (tests only), runs after the pts updates and before COMMIT; an error
	// from it rolls the whole append back (TestAppendPtsSameTx).
	beforeCommit func(context.Context, pgx.Tx) error
	// afterMembers, when set (tests only), runs right after Append has read the members a message
	// goes to; the membership race tests pause there.
	afterMembers func(context.Context, pgx.Tx) error
}

// NewMessages returns the Conversation Log over p.
func NewMessages(p *Pool) *Messages { return &Messages{p: p} }

var _ appchat.MessageAppender = (*Messages)(nil)

// MaxSeq returns the highest seq written for conv (0 if none). The Sequencer calls it when it
// first touches a conversation after taking a partition: the Log, not memory, is the source
// of truth for "where did the previous owner stop?"
func (s *Messages) MaxSeq(ctx context.Context, convID int64) (int64, error) {
	var n int64
	err := s.p.pgx.QueryRow(ctx,
		`SELECT COALESCE(MAX(server_id), 0) FROM messages WHERE conv_id = $1`, convID).Scan(&n)
	return n, err
}

// msgColumns is the one column list scanMessage reads, used by every query that returns
// messages. Queries that join the outbox select its keys in a derived table (no created_at of its
// own), so these unqualified names stay unambiguous; a third, hand-qualified copy of this list
// used to mean a new column was three edits and a runtime scan error if one was missed.
const msgColumns = `conv_id, server_id, server_msg_id, sender_user, sender_device, body, created_at, attachment,
	kind, COALESCE(ref_seq, 0), recalled_at IS NOT NULL, sealed`

// scanMessage turns one row (in msgColumns order) into the domain Message.
func scanMessage(row pgx.Row) (chat.Message, error) { return scanMessageWith(row) }

// scanMessageWith is scanMessage for a query that selects extra columns after msgColumns (the
// outbox queries add event_seq and the lease token); extra are the Scan destinations for them.
func scanMessageWith(row pgx.Row, extra ...any) (chat.Message, error) {
	var r messageRow
	dest := append([]any{&r.ConvID, &r.Seq, &r.ServerMsgID, &r.Sender, &r.SenderDevice, &r.Body, &r.CreatedAt,
		&r.Attachment, &r.Kind, &r.RefSeq, &r.Recalled, &r.Sealed}, extra...)
	if err := row.Scan(dest...); err != nil {
		return chat.Message{}, err
	}
	return messageFromRow(r)
}

// Append persists one message in a single transaction, and returns (message, duplicate, error).
// Order matters:
//
//  0. Register (ZL-M9). Make sure the sender's user and device rows exist, and refuse a disabled
//     user or a revoked device (ErrUserDisabled / ErrDeviceRevoked). It comes before dedupe on
//     purpose: a revoked device retrying a message that already committed must be refused, not
//     handed the old ACK, or a revoked device would keep talking to the server. It also has to
//     precede the insert, whose foreign key needs the device row.
//  1. Dedupe. If (user, device, client_msg_id) already exists this is a retry: return
//     the original row with dup=true, so the client gets the same seq and server id as the
//     first time. If that row belongs to another conversation or carries other content
//     (spec §10 F3), return ErrIDReused.
//  2. Device order (ZL-M2). If DevSeq > 0 it must be last+1 for (user, device, inc, conv),
//     else OutOfOrderError. This runs AFTER dedupe on purpose: a retry of a committed message
//     has an old DevSeq and must get its original ACK back, not an "out of order" refusal.
//     Within one core the Sequencer's per-conv mutex serializes this check with the insert.
//     Across cores (an old and a new owner during a handover) that mutex doesn't exist, so the
//     partial UNIQUE index on dev_seq is the real guarantee: a second message with the same
//     number fails the INSERT.
//     2b. Recall rules (ZL-M4): a recall locks its target and checks it (lockRecallable);
//     after the insert, the target is blanked (blankRecalled).
//  3. Fencing. UPDATE partition_epoch to our epoch only if no higher epoch was seen. Zero
//     rows updated means a newer owner exists, so return ErrFenced. The UPDATE also takes a
//     row lock, so an old and a new owner can't both pass the check in the same instant:
//     the second waits, then sees the new epoch.
//  4. Insert with a UUIDv7 server id (time-ordered, like a Snowflake id). A recall then blanks
//     its target and writes its audit record (ZL-M4, ZL-M7).
//  5. Event (ZL-M9). Write the message_created row of observation_events, numbered by the
//     conversation's counter, and return that number as Message.EventSeq. It is taken here, inside
//     the transaction, so a failure anywhere after it rolls the number back and the log has no gap.
//  6. Outbox row (ZL-M2), so the commit also records "this still has to be fanned out".
//  7. Optional pg_notify, which Postgres delivers only if the transaction commits.
//  8. Per-user pts (v1, spec §6.1): one update (kind message or recall) in the log of every
//     active member, read from conv_members inside this tx, returned as Message.Pts. The
//     conversation row is held FOR SHARE from that read to COMMIT, so a concurrent AddMember /
//     RemoveMember (FOR UPDATE) is ordered before or after this message, never across it. It is
//     LAST because it locks user_pts rows; the lock order is content rows → conversation row →
//     user_pts (appendUpdates). One message is one pts per member (count 1).
//
// A dedupe hit (step 1) returns the original message with its original EventSeq and Pts.
//
// Only after COMMIT returns does the caller ACK. That is "persist before ACK" (§4 detail 3).
func (s *Messages) Append(ctx context.Context, m chat.NewMessage) (chat.Message, bool, error) {
	tx, err := s.p.pgx.Begin(ctx)
	if err != nil {
		return chat.Message{}, false, err
	}
	defer tx.Rollback(ctx)

	if err := register(ctx, tx, m.SenderUser, m.SenderDevice, m.ConvID); err != nil {
		return chat.Message{}, false, err
	}

	if existing, found, err := findDuplicate(ctx, tx, m); err != nil {
		return chat.Message{}, false, err
	} else if found {
		return existing, true, nil
	}

	if m.DevSeq > 0 {
		var last int64
		if err := tx.QueryRow(ctx,
			`SELECT COALESCE(MAX(dev_seq), 0) FROM messages
			 WHERE sender_user = $1 AND sender_device = $2 AND inc = $3 AND conv_id = $4 AND dev_seq > 0`,
			m.SenderUser, m.SenderDevice, m.Inc, m.ConvID).Scan(&last); err != nil {
			return chat.Message{}, false, err
		}
		if m.DevSeq != last+1 {
			return chat.Message{}, false, &chat.OutOfOrderError{Expect: last + 1}
		}
	}

	if m.Kind == proto.KindRecall {
		if err := lockRecallable(ctx, tx, m); errors.Is(err, chat.ErrNotAllowed) {
			// A racing copy of this same recall may have committed while we waited on the
			// lock; this fresh statement sees it, and that is a duplicate ACK, not a refusal.
			if existing, found, derr := findDuplicate(ctx, tx, m); derr != nil {
				return chat.Message{}, false, derr
			} else if found {
				return existing, true, nil
			}
			return chat.Message{}, false, err
		} else if err != nil {
			return chat.Message{}, false, err
		}
	}

	tag, err := tx.Exec(ctx,
		`UPDATE partition_epoch SET epoch = $2 WHERE partition = $1 AND epoch <= $2`,
		m.Partition, m.Epoch)
	if err != nil {
		return chat.Message{}, false, err
	}
	if tag.RowsAffected() == 0 {
		return chat.Message{}, false, conversation.ErrFenced
	}

	id, err := uuid.NewV7()
	if err != nil {
		return chat.Message{}, false, err
	}
	// media_id is copied out of the attachment into its own column so CanReadMedia can find
	// "messages that reference this file" through an index (ZL-M3).
	var mediaID any
	if m.Attachment != nil {
		mediaID = m.Attachment.MediaID
	}
	var refSeq any
	if m.RefSeq > 0 {
		refSeq = m.RefSeq
	}
	encoded, err := attachmentJSON(m.Attachment)
	if err != nil {
		return chat.Message{}, false, err
	}
	var attachment any // a nil interface is a NULL column
	if encoded != nil {
		attachment = encoded
	}
	out, err := scanMessage(tx.QueryRow(ctx,
		`INSERT INTO messages (conv_id, server_id, server_msg_id, sender_user, sender_device,
		                       client_msg_id, body, epoch, dev_seq, inc, media_id, attachment, kind, ref_seq, sealed)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
		 RETURNING `+msgColumns,
		m.ConvID, m.ServerID, id, m.SenderUser, m.SenderDevice, m.ClientMsgID, m.Body, m.Epoch, m.DevSeq, m.Inc,
		mediaID, attachment, storedKind(m.Kind), refSeq, m.Sealed))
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
		// ZL-M7 A8: the recall's audit record commits or rolls back with the recall. Lock order
		// is partition row (above) then the audit lock, and nothing holding the audit lock ever
		// waits for a partition row, so the two can't deadlock.
		if err := appendAudit(ctx, tx, appaudit.Event{ActorUser: m.SenderUser, ActorDevice: m.SenderDevice,
			Action: "message.recall", Object: recallObject(m.ConvID, m.RefSeq), Outcome: "allow"}); err != nil {
			return chat.Message{}, false, err
		}
	}
	if out.EventSeq, err = appendCreatedEvent(ctx, tx, m); err != nil {
		return chat.Message{}, false, err
	}
	// The outbox row is keyed by the event, not the message (ZL-M9): a later reaction on this
	// message gets its own row instead of colliding with this one.
	if _, err := tx.Exec(ctx, `INSERT INTO outbox (conv_id, server_id, event_seq) VALUES ($1, $2, $3)`,
		m.ConvID, m.ServerID, out.EventSeq); err != nil {
		return chat.Message{}, false, err
	}
	// Wake every core's sweeper (ZL-M2b). Postgres queues the notification inside the
	// transaction and delivers it only on COMMIT, so a rolled-back message wakes nobody.
	if !s.SkipNotify {
		payload := strconv.FormatInt(m.ConvID, 10) + ":" + strconv.FormatInt(out.EventSeq, 10)
		if _, err := tx.Exec(ctx, `SELECT pg_notify($1, $2)`, OutboxChannel, payload); err != nil {
			return chat.Message{}, false, err
		}
	}
	// Hold the conversation row (FOR SHARE) from the member read to COMMIT, so a membership change
	// can't land in between: AddMember's admit trigger and RemoveMember take it FOR UPDATE, so they
	// wait for this send (and the join point they record sees it) or this read waits for them.
	// Sends share it, so they don't wait on each other. (The message insert's FK check already
	// holds a KEY SHARE on it; this makes the rule explicit rather than a side effect.)
	if _, err := tx.Exec(ctx, `SELECT 1 FROM conversations WHERE conv_id = $1 FOR SHARE`, m.ConvID); err != nil {
		return chat.Message{}, false, err
	}
	members, err := activeMembers(ctx, tx, m.ConvID)
	if err != nil {
		return chat.Message{}, false, err
	}
	if s.afterMembers != nil {
		if err := s.afterMembers(ctx, tx); err != nil {
			return chat.Message{}, false, err
		}
	}
	if out.Pts, err = appendUpdates(ctx, tx, updateKindOf(m.Kind), m.ConvID, m.ServerID, members, 1); err != nil {
		return chat.Message{}, false, err
	}
	if s.beforeCommit != nil {
		if err := s.beforeCommit(ctx, tx); err != nil {
			return chat.Message{}, false, err
		}
	}
	return out, false, tx.Commit(ctx)
}

// sameContent reports whether a retry carries what the stored message was sent with (spec §10
// F3: a DUP whose conv_id OR content differs is a reused id, not a retry). Content is the body,
// the ciphertext, the recall target and the attachment's media id (the server rewrote the rest of
// the attachment). A message recalled since has its content blanked, so it cannot be compared:
// any retry of it is taken as the retry it almost certainly is.
func sameContent(stored chat.Message, m chat.NewMessage) bool {
	if stored.Recalled {
		return true
	}
	if stored.Body != m.Body || stored.Kind != m.Kind || stored.RefSeq != m.RefSeq || !bytes.Equal(stored.Sealed, m.Sealed) {
		return false
	}
	if (stored.Attachment == nil) != (m.Attachment == nil) {
		return false
	}
	return stored.Attachment == nil || stored.Attachment.MediaID == m.Attachment.MediaID
}

// findDuplicate looks up an earlier message with the same (sender_user, sender_device,
// client_msg_id) inside tx, so a retry gets the original back. The same key already used in a
// different conversation, or with other content (sameContent), is ErrIDReused. The original's EventSeq is read back from its event row,
// and its per-user pts from user_updates.
// Append calls it twice for recalls: up front, and again after a refused lock, because a concurrent
// copy may have committed in between.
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
	if existing.ConvID != m.ConvID || !sameContent(existing, m) {
		return chat.Message{}, false, chat.ErrIDReused
	}
	// The retry must see the same event_seq as the first ACK. A message with no event (written
	// by a binary that predates ZL-M9 and not yet backfilled) keeps EventSeq 0 rather than failing
	// the retry forever; `chat migrate` gives it one.
	err = tx.QueryRow(ctx,
		`SELECT event_seq FROM observation_events
		 WHERE conv_id = $1 AND message_seq = $2 AND kind = 'message_created'`,
		existing.ConvID, existing.ServerID).Scan(&existing.EventSeq)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return chat.Message{}, false, err
	}
	// ... and the same per-user pts (v1).
	if existing.Pts, err = writtenUpdates(ctx, tx, updateKindOf(existing.Kind), existing.ConvID, existing.ServerID); err != nil {
		return chat.Message{}, false, err
	}
	return existing, true, nil
}

// DeviceState answers the CS's POST /hello (v5, spec §10 F3), in one round trip:
//   - the device's HIGHEST accepted client_msg_id ("" when it never sent one). Ids are compared
//     longer-first, then byte by byte, so a decimal id (the client's clock) compares as a number
//     and equal-length ids (UUIDs) in byte order. A client mints its next ids above
//     max(its own, this), so it never reuses one after losing its DB;
//   - the user's current pts (0 before their first update). The CS never trusts a HELLO pts
//     above it: a client ahead of a server that lost state would otherwise see every push up to
//     its stale pts dropped as "already seen".
func (s *Messages) DeviceState(ctx context.Context, user, device string) (string, int64, error) {
	var id *string
	var pts int64
	err := s.p.pgx.QueryRow(ctx,
		`SELECT (SELECT client_msg_id FROM messages WHERE sender_user = $1 AND sender_device = $2
		          ORDER BY length(client_msg_id) DESC, client_msg_id COLLATE "C" DESC LIMIT 1),
		        COALESCE((SELECT pts FROM user_pts WHERE user_id = $1), 0)`, user, device).Scan(&id, &pts)
	if err != nil {
		return "", 0, err
	}
	if id == nil {
		return "", pts, nil
	}
	return *id, pts, nil
}
