package chat

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/conversation"
)

// MessageAppender is what the Sequencer needs from durable storage. The Postgres adapter
// satisfies it; the Sequencer never sees a transaction, a pool or an SQL type.
type MessageAppender interface {
	MaxSeq(ctx context.Context, convID int64) (int64, error)
	Append(ctx context.Context, m chat.NewMessage) (chat.Message, bool, error) // bool = duplicate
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

// Forwarder sends a SEND to the core that owns the partition and returns that core's answer.
type Forwarder interface {
	Send(ctx context.Context, owner conversation.Owner, cmd SendCommand) (SendResult, error)
}

// DeliveryScheduler starts delivery of a committed message. It must not tie delivery to the
// caller's context: the caller may hang up the moment it has its ACK.
type DeliveryScheduler interface {
	Schedule(ctx context.Context, m chat.Message)
}

// MessageReader reads a page of the Conversation Log from the primary.
type MessageReader interface {
	Range(ctx context.Context, convID, fromSeq int64, limit int) ([]chat.Message, error)
}

// InboxReader reads the per-user sidebar and the per-conversation receipt snapshot.
type InboxReader interface {
	List(ctx context.Context, user string, limit int) ([]chat.InboxItem, error)
	Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error)
}
