package chat

import (
	"context"
	"math"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
)

// IDs mints server_ids (a Snowflake generator).
type IDs interface {
	Next() (int64, error)
}

// Targets names the fan-out partitions a message in conv from sender must reach (the membership
// cache: every member device except the sending one).
type Targets interface {
	TargetPartitions(ctx context.Context, conv int64, sender queue.Device) ([]int, error)
}

// MessageSaver stores one message with its server_id and its fan-out tasks in one transaction;
// bool = it was a retry of a stored message, returned as stored.
type MessageSaver interface {
	Save(ctx context.Context, m chat.NewMessage, id int64, parts []int) (chat.Message, bool, error)
}

// FanoutWaker tells this core's fan-out worker that partitions have new tasks (the fast path;
// without it the worker finds them on its next poll).
type FanoutWaker interface {
	Wake(parts []int)
}

// HistoryReader reads a page of a conversation's history, newest first, below a server_id.
type HistoryReader interface {
	History(ctx context.Context, convID, beforeServerID int64, limit int) ([]chat.Message, bool, error)
}

// Membership answers "may this user read and write this conversation?". The Postgres adapter and
// the membership cache both satisfy it.
type Membership interface {
	IsMember(ctx context.Context, convID int64, user string) (bool, error)
}

// EncryptionModes reports whether a conversation is end-to-end encrypted, and since which server_id.
type EncryptionModes interface {
	E2EESince(ctx context.Context, conv int64) (since int64, on bool, err error)
}

// Attachments checks a claimed attachment and returns the server's version of it, the one that
// gets stored (ZL-M3). An unusable claim comes back as ErrAttachmentUnusable.
type Attachments interface {
	AttachmentFor(ctx context.Context, user string, claim chat.Attachment) (chat.Attachment, error)
}

// LastIDReader reads the newest server_id of a conversation, always from the primary.
type LastIDReader interface {
	LastServerID(ctx context.Context, convID int64) (int64, error)
}

// InboxReader reads the per-user sidebar and the per-conversation receipt snapshot.
type InboxReader interface {
	List(ctx context.Context, user string, limit int) ([]chat.InboxItem, error)
	Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error)
}

// CursorMove is what one MoveReceipts call did to a user's two cursors. A cursor that didn't
// move has From == To.
type CursorMove struct {
	DeliveredFrom, DeliveredTo int64
	ReadFrom, ReadTo           int64
}

// Moved reports whether either cursor went forward.
func (m CursorMove) Moved() bool { return m.DeliveredTo > m.DeliveredFrom || m.ReadTo > m.ReadFrom }

// Range is (lo, hi]: every seq that became delivered or read in this move. Only meaningful
// when Moved.
func (m CursorMove) Range() (lo, hi int64) {
	lo = math.MaxInt64
	if m.DeliveredTo > m.DeliveredFrom {
		lo, hi = m.DeliveredFrom, m.DeliveredTo
	}
	if m.ReadTo > m.ReadFrom {
		lo, hi = min(lo, m.ReadFrom), max(hi, m.ReadTo)
	}
	return lo, hi
}

// Cursors stores a user's read and delivered cursors. Both are max-merges, so no partition owner
// is needed.
type Cursors interface {
	MoveReceipts(ctx context.Context, user string, conv, delivered, read int64) (CursorMove, error)
	MarkRead(ctx context.Context, user string, convID, seq int64) error
}

// CursorSink is told about every cursor move so it can make the cursors durable out of band
// (ZL-M9 RC-15). Redis answers the live receipts; the sink copies them to Postgres a moment later,
// so a Redis flush costs at most one tick of receipts. It is optional: nil keeps receipts in
// Redis only. CursorFlusher is the implementation.
type CursorSink interface {
	Mark(c chat.ReceiptState)
}

// ReceiptSnapshots is the durable copy of the receipt cursors. SYNC falls back to it when Redis
// answers with nothing, which is what a flushed or replaced Redis looks like. Optional.
type ReceiptSnapshots interface {
	Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error)
}

// Senders lists who sent normal messages in (from, to] of a conversation, other than except.
type Senders interface {
	SendersIn(ctx context.Context, convID, from, to int64, except string) ([]string, error)
}

// ReceiptPublisher delivers a receipt to every device of users.
type ReceiptPublisher interface {
	DeliverReceipt(ctx context.Context, rc chat.ReceiptState, users []string) error
}

// ReceiptRunner runs a receipt job on a context detached from the request, inside the receipt
// bulkhead. It returns false, without running the job, when the bulkhead is full or the process
// is shutting down.
type ReceiptRunner interface {
	Run(job func(ctx context.Context)) bool
}

// ReceiptMetrics counts receipt events.
type ReceiptMetrics interface {
	Shed()       // a notification was dropped because the receipt bulkhead was full
	SenderLoad() // one sender-range lookup went to Postgres
}

