package chat

import (
	"context"
	"math"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
)

// MessageAppender is what the Sequencer needs from durable storage. The Postgres adapter
// satisfies it; the Sequencer never sees a transaction, a pool or an SQL type.
type MessageAppender interface {
	MaxSeq(ctx context.Context, convID int64) (int64, error)
	// AppendBatch saves a batch in one transaction: the items it writes get contiguous server_ids
	// from ms[0].ServerID, and every member one pts range (spec §10 F2b). One BatchItem per message.
	AppendBatch(ctx context.Context, ms []chat.NewMessage) ([]chat.BatchItem, error)
}

// Membership answers "may this user read and write this conversation?". The Postgres adapter and
// the membership cache both satisfy it.
type Membership interface {
	IsMember(ctx context.Context, convID int64, user string) (bool, error)
}

// EncryptionModes reports whether a conversation is end-to-end encrypted, and since which seq.
type EncryptionModes interface {
	E2EESince(ctx context.Context, conv int64) (since int64, on bool, err error)
}

// Attachments checks a claimed attachment and returns the server's version of it, the one that
// gets stored (ZL-M3). An unusable claim comes back as ErrAttachmentUnusable.
type Attachments interface {
	AttachmentFor(ctx context.Context, user string, claim chat.Attachment) (chat.Attachment, error)
}

// Ownership is the lease table as the SEND use case sees it.
type Ownership interface {
	Epoch(p int) (int64, bool)
	Owner(ctx context.Context, p int) (conversation.Owner, bool, error)
	TryAcquireWithinShare(ctx context.Context, p int) (int64, bool, error)
	Fenced(ctx context.Context, p int, epoch, seen int64) error
}

// PartitionEpochs reads the highest epoch Postgres has seen for a partition.
type PartitionEpochs interface {
	PartitionEpoch(ctx context.Context, p int) (int64, error)
}

// Forwarder sends a SEND_BATCH to the core that owns the partition and returns that core's answer.
type Forwarder interface {
	SendBatch(ctx context.Context, owner conversation.Owner, cmd SendBatchCommand) (SendBatchResult, error)
}

// DeliveryScheduler starts delivery of committed messages. It must not tie delivery to the
// caller's context: the caller may hang up the moment it has its ACK. The messages of one call
// are delivered in the given order (a batch's pts order), one after another.
type DeliveryScheduler interface {
	Schedule(ctx context.Context, ms ...chat.Message)
}

// MessageReader reads a page of the Conversation Log. The primary and the read replica both
// satisfy it.
type MessageReader interface {
	Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error)
}

// SeqReader reads the highest seq written for a conversation, always from the primary.
type SeqReader interface {
	MaxSeq(ctx context.Context, convID int64) (int64, error)
}

// CursorMove is what one MoveReceipts call did to a user's two cursors. A cursor that didn't
// move has From == To.
type CursorMove struct {
	DeliveredFrom, DeliveredTo int64
	ReadFrom, ReadTo           int64
	ReadAt                     int64 // the stored read_at after the move (ms; 0 if never read)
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
	// MoveReceipts max-merges both cursors (0 = leave it); readAt (ms) is stored as read_at only
	// when read moves (v1/3, R4).
	MoveReceipts(ctx context.Context, user string, conv, delivered, read, readAt int64) (CursorMove, error)
	MarkRead(ctx context.Context, user string, convID, seq int64) error
}

// ReadLog writes my READ to my own update log (v1/3, Ruling R3): read_id max-merged and, only if
// it moved, one `read` update in the same transaction. The Postgres pool implements it.
type ReadLog interface {
	AppendRead(ctx context.Context, user string, conv, upTo int64, at time.Time) (moved bool, pts chat.UserPts, err error)
}

// UpdatePusher pushes an update of user's own log to user's devices except exceptDevice
// (v1/3: my READ reaches my other devices). Best-effort; the delivery Fanout implements it.
type UpdatePusher interface {
	PushUpdate(ctx context.Context, user, exceptDevice string, u chat.Update) error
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

// Peer is one live core as it announced itself in the directory.
type Peer struct {
	Node string
	Addr string
}

// LeaseBackend is where partition leases live (ZL-M8 A16). Two implementations exist, which is
// what justifies an interface in a repo that otherwise has none: Redis (Lua scripts; a single
// node, so its epoch counter can be lost and is repaired from Postgres) and etcd (Raft-replicated,
// its revision is a linearizable, ever-growing epoch). Everything above it (fair share, hand-off,
// the SEND use case's use) is the same for both, and so is the safety argument: Postgres refuses
// any write with an older epoch. Epoch 0 from Acquire means someone else holds p.
type LeaseBackend interface {
	Acquire(ctx context.Context, p int, node, addr string) (epoch int64, ok bool, err error)
	Renew(ctx context.Context, p int, me conversation.Owner) (bool, error)
	Release(ctx context.Context, p int, me conversation.Owner) error
	Fence(ctx context.Context, p int, me conversation.Owner, seen int64) error
	Owner(ctx context.Context, p int) (conversation.Owner, bool, error)
	Owners(ctx context.Context) ([]conversation.Owner, error) // the current owner of every held partition
}

// PeerDirectory is the live-core directory fair share reads: a liveness hint, not a safety
// property. It stays in Redis whichever LeaseBackend is used.
type PeerDirectory interface {
	// Heartbeat (re)announces self for one more LeaseTTL and prunes entries that ran out.
	Heartbeat(ctx context.Context, self Peer) error
	// LivePeers lists every core whose entry has not run out.
	LivePeers(ctx context.Context) ([]Peer, error)
	// Leave removes self from the directory (graceful shutdown).
	Leave(ctx context.Context, self Peer) error
}
