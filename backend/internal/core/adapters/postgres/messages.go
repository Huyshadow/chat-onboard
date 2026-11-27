package postgres

import (
	"bytes"
	"context"
	"errors"
	"maps"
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
	kind, COALESCE(ref_seq, 0), recalled_at IS NOT NULL, sealed, client_msg_id`

// scanMessage turns one row (in msgColumns order) into the domain Message.
func scanMessage(row pgx.Row) (chat.Message, error) { return scanMessageWith(row) }

// scanMessageWith is scanMessage for a query that selects extra columns after msgColumns (the
// outbox queries add event_seq and the lease token); extra are the Scan destinations for them.
func scanMessageWith(row pgx.Row, extra ...any) (chat.Message, error) {
	var r messageRow
	dest := append([]any{&r.ConvID, &r.Seq, &r.ServerMsgID, &r.Sender, &r.SenderDevice, &r.Body, &r.CreatedAt,
		&r.Attachment, &r.Kind, &r.RefSeq, &r.Recalled, &r.Sealed, &r.ClientMsgID}, extra...)
	if err := row.Scan(dest...); err != nil {
		return chat.Message{}, err
	}
	return messageFromRow(r)
}

// errBatchShape: a batch is one conversation from one device, at most chat.MaxBatch messages,
// and a recall travels alone (spec §10 R2), so one range in the log has one update kind. The
// SEND_BATCH use case refuses other shapes before they get here; this is the backstop.
var errBatchShape = errors.New("postgres: a batch is 1..MaxBatch messages of one conversation and device, a recall alone")

// Append persists one message: AppendBatch of one, answered the pre-batch way (message,
// duplicate, error), with a rejected item as its error (ErrIDReused, ErrNotAllowed).
func (s *Messages) Append(ctx context.Context, m chat.NewMessage) (chat.Message, bool, error) {
	items, err := s.AppendBatch(ctx, []chat.NewMessage{m})
	if err != nil {
		return chat.Message{}, false, err
	}
	switch it := items[0]; it.Status {
	case chat.ItemDup:
		return it.Msg, true, nil
	case chat.ItemRejected:
		if it.Code == chat.RejectIDReused {
			return chat.Message{}, false, chat.ErrIDReused
		}
		return chat.Message{}, false, chat.ErrNotAllowed
	default:
		return it.Msg, false, nil
	}
}

// AppendBatch persists a SEND_BATCH in ONE transaction (spec §6.1: if it fails nothing is saved)
// and returns one BatchItem per message, in the batch's order. Order inside the tx:
//
//  0. Register (ZL-M9). Make sure the sender's user and device rows exist, and refuse a disabled
//     user or a revoked device (ErrUserDisabled / ErrDeviceRevoked) for the whole batch. It comes
//     before dedupe on purpose: a revoked device retrying a message that already committed must be
//     refused, not handed the old ACK. It also has to precede the inserts, whose foreign key needs
//     the device row.
//  1. Dedupe, per item. If (user, device, client_msg_id) already exists the item is a retry: it
//     is answered dup with the ORIGINAL row, server_id, event_seq and per-user pts, so a resent
//     batch whose ACK was lost gets exactly the first answer. The same key in another conversation
//     or with other content (spec §10 F3) is rejected/id_reused, alone: the rest still commit
//     (Ruling R3). The same id twice in one batch: the second is a dup of the first (same
//     content) or id_reused (other content).
//     There is no per-device order check any more (v1 dropped dev_seq): the client sends one
//     batch per chat at a time, and dedupe makes every resend safe.
//     1b. Recall rules (ZL-M4): a recall (always alone) locks its target and checks it
//     (lockRecallable); a refusal is rejected/not_allowed, unless a racing copy of this same
//     recall committed meanwhile (then dup). After the insert, the target is blanked.
//  2. Fencing. UPDATE partition_epoch to our epoch only if no higher epoch was seen. Zero rows
//     updated means a newer owner exists: ErrFenced for the whole batch. The UPDATE also takes a
//     row lock, so an old and a new owner can't both pass the check in the same instant.
//  3. Inserts, with UUIDv7 server ids. The items to write get CONTIGUOUS server_ids from
//     ms[0].ServerID (the Sequencer's next free id) in batch order; dup and rejected items take
//     none, so the range below covers exactly the written messages. A recall then blanks its
//     target and writes its audit record (ZL-M4, ZL-M7).
//  4. Per message: its message_created event (ZL-M9, the number becomes Message.EventSeq), its
//     outbox row (ZL-M2, keyed by event_seq) and the optional pg_notify (delivered only on COMMIT).
//  5. Per-user pts (spec §6.1, §10 F2b): the conversation row FOR SHARE (a membership change can't
//     land between "who gets it" and COMMIT), the active members, then ONE range of n pts per
//     member (appendUpdates, count = n, at the LAST server_id). It is last because it locks the
//     hot user_pts rows (lock order F2c). The message at server_id sid gets, for each member, pts
//     end − (last − sid) with count 1: that is what the ACK, the push and getDifference carry
//     (Ruling R1).
//
// A batch with nothing to write (every item dup or rejected) commits nothing. Only after COMMIT
// returns does the caller ACK ("persist before ACK", §4 detail 3).
func (s *Messages) AppendBatch(ctx context.Context, ms []chat.NewMessage) ([]chat.BatchItem, error) {
	if len(ms) == 0 || len(ms) > chat.MaxBatch {
		return nil, errBatchShape
	}
	first := ms[0]
	for _, m := range ms {
		if m.ConvID != first.ConvID || m.SenderUser != first.SenderUser || m.SenderDevice != first.SenderDevice ||
			(m.Kind == proto.KindRecall && len(ms) > 1) {
			return nil, errBatchShape
		}
	}
	tx, err := s.p.pgx.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	if err := register(ctx, tx, first.SenderUser, first.SenderDevice, first.ConvID); err != nil {
		return nil, err
	}

	items := make([]chat.BatchItem, len(ms))
	rejected := chat.BatchItem{Status: chat.ItemRejected, Code: chat.RejectIDReused}
	var write []int             // indexes of the items to insert, in batch order
	firstOf := map[string]int{} // client id -> index of the item written for it in this batch
	dupOf := map[int]int{}      // an in-batch repeat -> the item it repeats
	for i, m := range ms {
		if j, seen := firstOf[m.ClientMsgID]; seen {
			if sameNew(ms[j], m) {
				dupOf[i] = j
			} else {
				items[i] = rejected
			}
			continue
		}
		existing, found, err := findDuplicate(ctx, tx, m)
		switch {
		case errors.Is(err, chat.ErrIDReused):
			items[i] = rejected
		case err != nil:
			return nil, err
		case found:
			items[i] = chat.BatchItem{Msg: existing, Status: chat.ItemDup}
		default:
			firstOf[m.ClientMsgID] = i
			write = append(write, i)
		}
	}

	if len(write) == 1 && ms[write[0]].Kind == proto.KindRecall {
		i := write[0]
		if err := lockRecallable(ctx, tx, ms[i]); errors.Is(err, chat.ErrNotAllowed) {
			// A racing copy of this same recall may have committed while we waited on the
			// lock; this fresh statement sees it, and that is a duplicate ACK, not a refusal.
			existing, found, derr := findDuplicate(ctx, tx, ms[i])
			switch {
			case errors.Is(derr, chat.ErrIDReused):
				items[i] = rejected
			case derr != nil:
				return nil, derr
			case found:
				items[i] = chat.BatchItem{Msg: existing, Status: chat.ItemDup}
			default:
				items[i] = chat.BatchItem{Status: chat.ItemRejected, Code: chat.RejectNotAllowed}
			}
			return items, nil // nothing to write: roll back
		} else if err != nil {
			return nil, err
		}
	}
	if len(write) == 0 {
		return items, nil
	}

	tag, err := tx.Exec(ctx,
		`UPDATE partition_epoch SET epoch = $2 WHERE partition = $1 AND epoch <= $2`,
		first.Partition, first.Epoch)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, conversation.ErrFenced
	}

	for k, i := range write {
		m := ms[i]
		m.ServerID = first.ServerID + int64(k)
		out, err := s.insertMessage(ctx, tx, m)
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.ConstraintName == "messages_recall_once" {
			// Only a recall can hit it, and a recall is alone: refuse it and write nothing.
			items[i] = chat.BatchItem{Status: chat.ItemRejected, Code: chat.RejectNotAllowed}
			return items, nil
		}
		if err != nil {
			return nil, err
		}
		items[i] = chat.BatchItem{Msg: out, Status: chat.ItemOK}
	}

	// Hold the conversation row (FOR SHARE) from the member read to COMMIT, so a membership change
	// can't land in between: AddMember's admit trigger and RemoveMember take it FOR UPDATE, so they
	// wait for this send (and the join point they record sees it) or this read waits for them.
	// Sends share it, so they don't wait on each other.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM conversations WHERE conv_id = $1 FOR SHARE`, first.ConvID); err != nil {
		return nil, err
	}
	members, err := activeMembers(ctx, tx, first.ConvID)
	if err != nil {
		return nil, err
	}
	if s.afterMembers != nil {
		if err := s.afterMembers(ctx, tx); err != nil {
			return nil, err
		}
	}
	n := len(write)
	last := first.ServerID + int64(n-1)
	ends, err := appendUpdates(ctx, tx, updateKindOf(first.Kind), first.ConvID, last, members, n)
	if err != nil {
		return nil, err
	}
	for k, i := range write {
		items[i].Msg.Pts = make(map[string]chat.UserPts, len(ends))
		for u, e := range ends {
			items[i].Msg.Pts[u] = chat.UserPts{Pts: e.Pts - int64(n-1-k), PtsCount: 1}
		}
	}
	for i, j := range dupOf {
		items[i] = chat.BatchItem{Msg: items[j].Msg, Status: chat.ItemDup}
		items[i].Msg.Pts = maps.Clone(items[j].Msg.Pts)
	}
	if s.beforeCommit != nil {
		if err := s.beforeCommit(ctx, tx); err != nil {
			return nil, err
		}
	}
	return items, tx.Commit(ctx)
}

// insertMessage writes one message of a batch at m.ServerID (steps 3-4 of AppendBatch): the row,
// a recall's blank + audit, its message_created event, its outbox row and the optional notify.
func (s *Messages) insertMessage(ctx context.Context, tx pgx.Tx, m chat.NewMessage) (chat.Message, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return chat.Message{}, err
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
		return chat.Message{}, err
	}
	var attachment any // a nil interface is a NULL column
	if encoded != nil {
		attachment = encoded
	}
	out, err := scanMessage(tx.QueryRow(ctx,
		`INSERT INTO messages (conv_id, server_id, server_msg_id, sender_user, sender_device,
		                       client_msg_id, body, epoch, media_id, attachment, kind, ref_seq, sealed)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
		 RETURNING `+msgColumns,
		m.ConvID, m.ServerID, id, m.SenderUser, m.SenderDevice, m.ClientMsgID, m.Body, m.Epoch,
		mediaID, attachment, storedKind(m.Kind), refSeq, m.Sealed))
	if err != nil {
		return chat.Message{}, err
	}
	if m.Kind == proto.KindRecall {
		if err := blankRecalled(ctx, tx, m); err != nil {
			return chat.Message{}, err
		}
		// ZL-M7 A8: the recall's audit record commits or rolls back with the recall. Lock order
		// is partition row (above) then the audit lock, and nothing holding the audit lock ever
		// waits for a partition row, so the two can't deadlock.
		if err := appendAudit(ctx, tx, appaudit.Event{ActorUser: m.SenderUser, ActorDevice: m.SenderDevice,
			Action: "message.recall", Object: recallObject(m.ConvID, m.RefSeq), Outcome: "allow"}); err != nil {
			return chat.Message{}, err
		}
	}
	if out.EventSeq, err = appendCreatedEvent(ctx, tx, m); err != nil {
		return chat.Message{}, err
	}
	// The outbox row is keyed by the event, not the message (ZL-M9): a later reaction on this
	// message gets its own row instead of colliding with this one.
	if _, err := tx.Exec(ctx, `INSERT INTO outbox (conv_id, server_id, event_seq) VALUES ($1, $2, $3)`,
		m.ConvID, m.ServerID, out.EventSeq); err != nil {
		return chat.Message{}, err
	}
	// Wake every core's sweeper (ZL-M2b). Postgres queues the notification inside the
	// transaction and delivers it only on COMMIT, so a rolled-back batch wakes nobody.
	if !s.SkipNotify {
		payload := strconv.FormatInt(m.ConvID, 10) + ":" + strconv.FormatInt(out.EventSeq, 10)
		if _, err := tx.Exec(ctx, `SELECT pg_notify($1, $2)`, OutboxChannel, payload); err != nil {
			return chat.Message{}, err
		}
	}
	return out, nil
}

// sameNew reports whether two messages of one batch carry the same content (the in-batch twin
// of sameContent): a repeated id with it is a dup, with other content a reused id.
func sameNew(a, b chat.NewMessage) bool {
	if a.Body != b.Body || a.Kind != b.Kind || a.RefSeq != b.RefSeq || !bytes.Equal(a.Sealed, b.Sealed) {
		return false
	}
	if (a.Attachment == nil) != (b.Attachment == nil) {
		return false
	}
	return a.Attachment == nil || a.Attachment.MediaID == b.Attachment.MediaID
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
