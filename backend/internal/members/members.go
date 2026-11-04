// Package members caches conversation membership (ZL-M6 WP8), the input to authorize (every
// request) and to fan-out (every message). Until ZL-M6 both went to Postgres every time, and kafka
// delivery asked twice per record.
//
// It is cache-aside with two ways to forget:
//   - invalidation: a trigger on conv_members NOTIFYs channel "members" with the conversation id
//     on every committed change, and Listen drops that entry (milliseconds);
//   - a TTL (30s in production), because NOTIFY is lossy: a notification sent while the listener
//     reconnects is gone. On every (re)connect the whole cache is dropped for the same reason.
//
// The cost is a stale window: up to TTL if a notification is lost, during which a removed member
// may still read (SYNC) and receive (DELIVER) the conversation. README "Known limits" says so.
package members

import (
	"context"
	"log/slog"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/huydang/backend/internal/store"
	"golang.org/x/sync/singleflight"
)

// Channel is the NOTIFY channel the conv_members trigger writes to.
const Channel = "members"

// DefaultTTL bounds how stale an entry may get when a notification is lost.
const DefaultTTL = 30 * time.Second

// entry is one conversation's member list and when it was read.
type entry struct {
	users []string
	at    time.Time
}

// Cache answers Members and IsMember from memory when it can. Safe for concurrent use.
type Cache struct {
	st  *store.Store
	ttl time.Duration

	mu    sync.Mutex
	m     map[int64]entry
	gen   uint64 // bumped by every invalidation; a load that raced one is not stored
	group singleflight.Group
	loads atomic.Int64
}

// New builds an empty cache over st.
func New(st *store.Store, ttl time.Duration) *Cache {
	return &Cache{st: st, ttl: ttl, m: map[int64]entry{}}
}

// Members returns conv's members, from memory if the entry is younger than the TTL. A load that
// overlapped an invalidation is returned but not stored: storing it could put back the very
// list the invalidation just removed, and keep it for a whole TTL.
func (c *Cache) Members(ctx context.Context, conv int64) ([]string, error) {
	c.mu.Lock()
	e, ok := c.m[conv]
	gen := c.gen
	c.mu.Unlock()
	if ok && time.Since(e.at) < c.ttl {
		return e.users, nil
	}
	// Single-flight (ZL-M7 A3): concurrent misses for one conversation share one query instead of
	// stampeding Postgres. The key carries gen so a caller that arrives after an invalidation
	// starts a fresh load rather than joining one that may return the list it just invalidated.
	v, err, _ := c.group.Do(strconv.FormatInt(conv, 10)+"@"+strconv.FormatUint(gen, 10), func() (any, error) {
		c.loads.Add(1)
		// The shared load must not die with whichever caller happened to start it: a request
		// cancelled by its client would fail every follower waiting on the same load (review #13).
		lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		users, err := c.st.Members(lctx, conv)
		if err != nil {
			return nil, err
		}
		slices.Sort(users)
		c.mu.Lock()
		if c.gen == gen {
			c.m[conv] = entry{users: users, at: time.Now()}
		}
		c.mu.Unlock()
		return users, nil
	})
	if err != nil {
		return nil, err
	}
	return v.([]string), nil
}

// Loads counts the Postgres loads this cache has run: the miss count, published as a metric
// so a stampede or an invalidation storm shows up on /debug/vars.
func (c *Cache) Loads() int64 { return c.loads.Load() }

// IsMember answers the Router's authorize question from the cached list.
func (c *Cache) IsMember(ctx context.Context, conv int64, user string) (bool, error) {
	users, err := c.Members(ctx, conv)
	if err != nil {
		return false, err
	}
	_, found := slices.BinarySearch(users, user)
	return found, nil
}

// Invalidate forgets conv.
func (c *Cache) Invalidate(conv int64) {
	c.mu.Lock()
	delete(c.m, conv)
	c.gen++
	c.mu.Unlock()
}

// invalidateAll forgets everything (a reconnect may have missed notifications).
func (c *Cache) invalidateAll() {
	c.mu.Lock()
	clear(c.m)
	c.gen++
	c.mu.Unlock()
}

// Listen keeps a LISTEN on Channel until ctx ends, reconnecting after 1s if it drops, and drops
// the entry of every conversation it hears about. onReady (may be nil) is called each time LISTEN
// is active.
func (c *Cache) Listen(ctx context.Context, onReady func()) {
	for ctx.Err() == nil {
		err := c.st.Listen(ctx, Channel, func() {
			c.invalidateAll()
			if onReady != nil {
				onReady()
			}
		}, func(payload string) {
			if conv, err := strconv.ParseInt(payload, 10, 64); err == nil {
				c.Invalidate(conv)
			}
		})
		if ctx.Err() != nil {
			return
		}
		slog.Warn("membership listener dropped; entries now expire by TTL only, reconnecting", "err", err)
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
}
