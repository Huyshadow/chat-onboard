package redis

import (
	"context"
	"errors"

	"github.com/huydang/backend/internal/contract/presence"
	goredis "github.com/redis/go-redis/v9"
)

// Presence reads the session registry (artifact §2 node "Session Registry", §2b.4): the address
// book that answers "which Connection Server holds user X's device Y right now?" The CS writes
// it (internal/registry, until R8); the core only reads.
//
// It is a HINT, not the truth. An entry can be stale for up to presence.TTL after a CS dies.
// Fan-out treats a miss or a stale entry the same way: the message is already durable, so the
// device will get it by SYNC when it reconnects. Nothing in the design trusts this map for
// correctness, only for latency.
type Presence struct{ rdb *goredis.Client }

// NewPresence reads sessions through an existing Redis client.
func NewPresence(rdb *goredis.Client) *Presence { return &Presence{rdb: rdb} }

// Lookup returns every device of the user that is believed to be connected (edge ⑩).
// An empty result means "send it to the inbox and let them SYNC later", not an error.
func (p *Presence) Lookup(ctx context.Context, user string) ([]presence.Session, error) {
	return sessions(p.rdb.HGetAll(ctx, presence.SessionsKey(user)))
}

// queueLookup is Lookup queued on a pipeline (ZL-M6): fan-out looks up every member in the same
// round trip as their inbox bumps. Read the answer with sessions after Exec.
func queueLookup(ctx context.Context, pipe goredis.Pipeliner, user string) *goredis.MapStringStringCmd {
	return pipe.HGetAll(ctx, presence.SessionsKey(user))
}

// sessions decodes a Lookup answer.
func sessions(cmd *goredis.MapStringStringCmd) ([]presence.Session, error) {
	m, err := cmd.Result()
	if err != nil {
		return nil, err
	}
	out := make([]presence.Session, 0, len(m))
	for device, node := range m {
		out = append(out, presence.Session{Device: device, Node: node})
	}
	return out, nil
}

// errsOf collects every queued command's error after Exec, not just the first: a failed bump
// for one member is reported, but the lookups that worked still deliver. A missing key
// (goredis.Nil) is an answer, not a failure.
func errsOf(cmds []goredis.Cmder) []error {
	var errs []error
	for _, c := range cmds {
		if err := c.Err(); err != nil && !errors.Is(err, goredis.Nil) {
			errs = append(errs, err)
		}
	}
	return errs
}
