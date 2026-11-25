package chat

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/domain/queue"
)

// ErrEvicted means a device asked for queue entries that were already trimmed (below its
// evicted_upto): it must refill its chats from history instead (diagram step 4). Nothing trims the
// queue yet (step 5), so this is only reachable by hand.
var ErrEvicted = errors.New("queue: entries evicted")

// PULL and VERIFY bounds.
const (
	MaxPullPage  = 200 // entries per PULL page
	MaxVerifyIDs = 200 // action_ids one VERIFY may ask for
)

// PullPage is one PULL answer: the entries after the asked id, whether more follow, and the
// device's newest action_id.
type PullPage struct {
	Entries      []queue.Entry
	HasMore      bool
	LastActionID int64
}

// Queue reads a device's queue: PULL pages from the ack point, VERIFY (PUSH_MISS) by ranges.
type Queue interface {
	Pull(ctx context.Context, d queue.Device, from int64, limit int) (PullPage, error)
	Entries(ctx context.Context, d queue.Device, rs []queue.Range) ([]queue.Entry, error)
}

// RangeSize counts the action_ids rs names; a VERIFY over MaxVerifyIDs is a bad request.
func RangeSize(rs []queue.Range) int64 {
	var n int64
	for _, r := range rs {
		if r.To >= r.From && r.From > 0 {
			n += r.To - r.From + 1
		}
	}
	return n
}
