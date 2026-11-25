package redis

import (
	"context"
	"errors"

	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	goredis "github.com/redis/go-redis/v9"
)

// Recipients is the fan-out's view of the user-keyed Redis state: inbox pointers, the sender's
// read cursor and the session registry, each call one pipeline (see appdelivery.Recipients).
type Recipients struct {
	rdb   *goredis.Client
	inbox *Inbox
}

var _ appdelivery.Recipients = (*Recipients)(nil)

// NewRecipients builds Recipients on rdb.
func NewRecipients(rdb *goredis.Client) *Recipients {
	return &Recipients{rdb: rdb, inbox: NewInbox(rdb)}
}

// Bump queues every member's inbox bump and each sender's read cursor (you have read your own
// message; without it your sends count as unread on your other devices) on ONE pipeline.
func (r *Recipients) Bump(ctx context.Context, bumps []appdelivery.Bump) error {
	if len(bumps) == 0 {
		return nil
	}
	pipe := r.rdb.Pipeline()
	for _, b := range bumps {
		r.inbox.QueueBump(ctx, pipe, b.User, b.Msg.ConvID, b.Msg.ServerID, b.Msg.TS)
		if b.User == b.Msg.Sender {
			r.inbox.QueueMarkRead(ctx, pipe, b.User, b.Msg.ConvID, b.Msg.ServerID)
		}
	}
	cmds, _ := pipe.Exec(ctx)
	return errors.Join(errsOf(cmds)...)
}

// Locate looks every user's sessions up in one pipeline.
func (r *Recipients) Locate(ctx context.Context, users []string) ([]appdelivery.Session, error) {
	return r.locate(ctx, r.rdb.Pipeline(), users)
}

// locate queues a registry lookup for every user on pipe, runs the pipeline, and returns the
// sessions found plus the error of every command that failed.
func (r *Recipients) locate(ctx context.Context, pipe goredis.Pipeliner, users []string) ([]appdelivery.Session, error) {
	lookups := make([]*goredis.MapStringStringCmd, len(users))
	for n, user := range users {
		lookups[n] = queueLookup(ctx, pipe, user)
	}
	cmds, _ := pipe.Exec(ctx)
	errs := errsOf(cmds)
	var out []appdelivery.Session
	for n, user := range users {
		found, err := sessions(lookups[n])
		if err != nil {
			continue // already in errs
		}
		for _, s := range found {
			out = append(out, appdelivery.Session{User: user, Device: s.Device, Node: s.Node})
		}
	}
	return out, errors.Join(errs...)
}
