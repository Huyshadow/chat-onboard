package chat

import (
	"context"

	"github.com/huydang/backend/internal/domain/chat"
)

// MessageAppender is what the Sequencer needs from durable storage. The Postgres adapter
// satisfies it; the Sequencer never sees a transaction, a pool or an SQL type.
type MessageAppender interface {
	MaxSeq(ctx context.Context, convID int64) (int64, error)
	Append(ctx context.Context, m chat.NewMessage) (chat.Message, bool, error) // bool = duplicate
}
