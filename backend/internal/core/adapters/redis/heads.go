package redis

import (
	"context"
	"errors"
	"github.com/huydang/backend/internal/contract/presence"

	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/queue"
	goredis "github.com/redis/go-redis/v9"
)

// Heads keeps each device's newest action_id under qhead:{user}:{device}. The fan-out worker
// writes it after each committed drain; the CS reads it in the same round trip as the presence
// refresh and puts it in PONG, so a lost last PUSH is found without a database read per PING.
// It only goes up: two cores may publish one device's heads out of order.
type Heads struct{ rdb *goredis.Client }

var _ appdelivery.Heads = (*Heads)(nil)

// NewHeads returns the head store on rdb.
func NewHeads(rdb *goredis.Client) *Heads { return &Heads{rdb: rdb} }

// HeadKey is the key of a device's head (presence.HeadKey, shared with the CS).
func HeadKey(d queue.Device) string { return presence.HeadKey(d.User, d.Device) }

// SetHeads raises each device's head to at least the given action_id, in one round trip.
func (h *Heads) SetHeads(ctx context.Context, heads map[queue.Device]int64) error {
	if len(heads) == 0 {
		return nil
	}
	pipe := h.rdb.Pipeline()
	for d, n := range heads {
		maxScript.Eval(ctx, pipe, []string{HeadKey(d)}, n)
	}
	cmds, _ := pipe.Exec(ctx)
	return errors.Join(errsOf(cmds)...)
}

// Head reads one device's head (0 when unknown).
func (h *Heads) Head(ctx context.Context, d queue.Device) (int64, error) {
	n, err := h.rdb.Get(ctx, HeadKey(d)).Int64()
	if errors.Is(err, goredis.Nil) {
		return 0, nil
	}
	return n, err
}
