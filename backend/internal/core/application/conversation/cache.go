// Package conversation holds the conversation use cases of the core: who is in a conversation,
// and how fast that answer comes back.
package conversation

import (
	"cmp"
	"context"
	"log/slog"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/huydang/backend/internal/domain/queue"
	"golang.org/x/sync/singleflight"
)

// DefaultTTL bounds how stale an entry may get when a notification is lost.
const DefaultTTL = 30 * time.Second

// entry is one conversation's member list and when it was read.
type entry struct {
	users []string
	at    time.Time
}

// devEntry is one conversation's member devices (v2 fan-out targets) and when they were read.
type devEntry struct {
	devs []queue.Device
	at   time.Time
}

// MembershipCache caches conversation membership (ZL-M6 WP8), the input to authorize (every
// request) and to fan-out (every message). Until ZL-M6 both went to Postgres every time, and
// delivery asked twice per message.
//
// It is cache-aside with two ways to forget:
//   - invalidation: a trigger on conv_members NOTIFYs channel "members" with the conversation id
//     on every committed change, and Listen drops that entry (milliseconds);
//   - a TTL (30s in production), because NOTIFY is lossy: a notification sent while the listener
//     reconnects is gone. On every (re)connect the whole cache is dropped for the same reason.
//
// The cost is a stale window: up to TTL if a notification is lost, during which a removed member
// may still read (SYNC) and receive (DELIVER) the conversation. README "Known limits" says so.
//
// v2: it also caches each conversation's member devices, the fan-out targets (Devices,
// TargetPartitions). A trigger on devices NOTIFYs "members" with "*" when a device is added or
// revoked, which drops every entry: device changes are rare (login, first HELLO, revoke), and a
// new device must be a target at once or its first messages never enter its queue.
//
// It answers Members and IsMember from memory when it can. Safe for concurrent use.
type MembershipCache struct {
	st     MemberStore
	events MemberEvents
	ttl    time.Duration

	mu    sync.Mutex
	m     map[int64]entry
	d     map[int64]devEntry
	gen   uint64 // bumped by every invalidation; a load that raced one is not stored
	group singleflight.Group
	loads atomic.Int64
}

// NewMembershipCache builds an empty cache over st. events may be nil when nothing invalidates
// entries but the TTL (Listen then returns at once).
func NewMembershipCache(st MemberStore, events MemberEvents, ttl time.Duration) *MembershipCache {
	return &MembershipCache{st: st, events: events, ttl: ttl, m: map[int64]entry{}, d: map[int64]devEntry{}}
}

// Members returns conv's members, from memory if the entry is younger than the TTL. A load that
// overlapped an invalidation is returned but not stored: storing it could put back the very
// list the invalidation just removed, and keep it for a whole TTL.
func (c *MembershipCache) Members(ctx context.Context, conv int64) ([]string, error) {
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
func (c *MembershipCache) Loads() int64 { return c.loads.Load() }

// IsMember answers the Router's authorize question from the cached list.
func (c *MembershipCache) IsMember(ctx context.Context, conv int64, user string) (bool, error) {
	users, err := c.Members(ctx, conv)
	if err != nil {
		return false, err
	}
	_, found := slices.BinarySearch(users, user)
	return found, nil
}

// Devices returns the devices of conv's active members, sorted, from memory if the entry is
// younger than the TTL; the same single-flight and invalidation rules as Members.
func (c *MembershipCache) Devices(ctx context.Context, conv int64) ([]queue.Device, error) {
	c.mu.Lock()
	e, ok := c.d[conv]
	gen := c.gen
	c.mu.Unlock()
	if ok && time.Since(e.at) < c.ttl {
		return e.devs, nil
	}
	v, err, _ := c.group.Do("d"+strconv.FormatInt(conv, 10)+"@"+strconv.FormatUint(gen, 10), func() (any, error) {
		c.loads.Add(1)
		lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		devs, err := c.st.MemberDevices(lctx, conv)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(devs, func(a, b queue.Device) int {
			return cmp.Or(cmp.Compare(a.User, b.User), cmp.Compare(a.Device, b.Device))
		})
		c.mu.Lock()
		if c.gen == gen {
			c.d[conv] = devEntry{devs: devs, at: time.Now()}
		}
		c.mu.Unlock()
		return devs, nil
	})
	if err != nil {
		return nil, err
	}
	return v.([]queue.Device), nil
}

// TargetPartitions lists, sorted and unique, the fan-out partitions of every device a message in
// conv from sender goes to: all member devices except the sending one (the sender's other devices
// get it too). Save writes one fanout_tasks row per partition.
func (c *MembershipCache) TargetPartitions(ctx context.Context, conv int64, sender queue.Device) ([]int, error) {
	devs, err := c.Devices(ctx, conv)
	if err != nil {
		return nil, err
	}
	parts := make([]int, 0, len(devs))
	for _, d := range devs {
		if d != sender {
			parts = append(parts, queue.PartitionOf(d.User, d.Device))
		}
	}
	slices.Sort(parts)
	return slices.Compact(parts), nil
}

// Invalidate forgets conv; conv 0 (a device changed somewhere) forgets everything.
func (c *MembershipCache) Invalidate(conv int64) {
	if conv == 0 {
		c.invalidateAll()
		return
	}
	c.mu.Lock()
	delete(c.m, conv)
	delete(c.d, conv)
	c.gen++
	c.mu.Unlock()
}

// invalidateAll forgets everything (a reconnect may have missed notifications).
func (c *MembershipCache) invalidateAll() {
	c.mu.Lock()
	clear(c.m)
	clear(c.d)
	c.gen++
	c.mu.Unlock()
}

// Listen keeps a subscription to membership changes until ctx ends, reconnecting after 1s if it
// drops, and drops the entry of every conversation it hears about. onReady (may be nil) is called
// each time the subscription is active.
func (c *MembershipCache) Listen(ctx context.Context, onReady func()) {
	if c.events == nil {
		return
	}
	for ctx.Err() == nil {
		err := c.events.Listen(ctx, func() {
			c.invalidateAll()
			if onReady != nil {
				onReady()
			}
		}, c.Invalidate)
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
