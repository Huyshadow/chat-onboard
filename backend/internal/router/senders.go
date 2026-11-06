package router

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/huydang/backend/internal/platform/observability/metrics"
	"golang.org/x/sync/singleflight"
)

// senderCache answers "who sent the messages in (lo, hi] of conv?" for receipts, loading each
// range from Postgres once (found by `chat sim`, 1000 users). Every reader of a group message
// asks about the same range: in a 200-member group, ~320 DELIVERED/READ per message. Before, each
// one ran the query and held a pool connection; 83,000 receipts were shed in one run.
//
// Caching is safe because the answer for a committed range never changes: a recall blanks the
// body but keeps sender_user and kind. Concurrent askers share one load (singleflight); at most
// maxSenderLoads loads run at once; entries live senderTTL and the map is dropped whole when it
// grows past senderMax, which bounds memory without an LRU.
type senderCache struct {
	mu    sync.Mutex
	m     map[string]senderEntry
	group singleflight.Group
	loads chan struct{}
	now   func() time.Time
}

type senderEntry struct {
	users []string
	at    time.Time
}

const (
	senderTTL = 30 * time.Second
	senderMax = 20_000
)

func newSenderCache() *senderCache {
	return &senderCache{m: map[string]senderEntry{}, loads: make(chan struct{}, maxSenderLoads), now: time.Now}
}

// get returns the senders in (lo, hi] other than except. load is store.SendersIn.
func (c *senderCache) get(ctx context.Context, conv, lo, hi int64, except string,
	load func(ctx context.Context, conv, from, to int64, except string) ([]string, error)) ([]string, error) {
	key := fmt.Sprintf("%d:%d:%d", conv, lo, hi)
	c.mu.Lock()
	e, ok := c.m[key]
	c.mu.Unlock()
	if !ok || c.now().Sub(e.at) > senderTTL {
		v, err, _ := c.group.Do(key, func() (any, error) {
			select {
			case c.loads <- struct{}{}:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			defer func() { <-c.loads }()
			metrics.ReceiptSenderLoads.Add(1)
			users, err := load(ctx, conv, lo, hi, "")
			if err != nil {
				return nil, err
			}
			c.mu.Lock()
			if len(c.m) >= senderMax {
				c.m = map[string]senderEntry{}
			}
			c.m[key] = senderEntry{users: users, at: c.now()}
			c.mu.Unlock()
			return users, nil
		})
		if err != nil {
			return nil, err
		}
		e.users = v.([]string)
	}
	return slices.DeleteFunc(slices.Clone(e.users), func(u string) bool { return u == except }), nil
}
