package redis

import (
	"context"
	"errors"

	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/chat"
	goredis "github.com/redis/go-redis/v9"
)

// Recipients is the fan-out's view of the user-keyed Redis state: the sender's read cursor and
// the session registry, each call one pipeline (see appdelivery.Recipients). There are no inbox
// pointers to bump since v1/1 (review M3): nothing read them.
type Recipients struct {
	rdb   *goredis.Client
	inbox *Inbox
}

var _ appdelivery.Recipients = (*Recipients)(nil)

// NewRecipients builds Recipients on rdb.
func NewRecipients(rdb *goredis.Client) *Recipients {
	return &Recipients{rdb: rdb, inbox: NewInbox(rdb)}
}

// BumpAndLocate queues the sender's read cursor and every member's session lookup on ONE
// pipeline and runs it once. (The name is kept from when it also bumped every member's inbox.)
func (r *Recipients) BumpAndLocate(ctx context.Context, users []string, m chat.Message) ([]appdelivery.Session, error) {
	pipe := r.rdb.Pipeline()
	r.inbox.QueueMarkRead(ctx, pipe, m.Sender, m.ConvID, m.ServerID)
	return r.locate(ctx, pipe, users)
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
