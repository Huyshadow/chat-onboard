// Package redis keeps the core's partition leases and its live-core directory in Redis: the Lua
// scripts behind appchat.LeaseBackend and appchat.PeerDirectory. The policy (fair share, renew,
// hand-off) is appchat.OwnershipManager's; this package only knows keys and scripts.
package redis

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	goredis "github.com/redis/go-redis/v9"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/conversation"
)

// encodeOwner encodes Owner as "node|addr|epoch", the exact value stored in Redis. Renew and
// release compare this whole string, so a new owner (different epoch) never matches.
func encodeOwner(o conversation.Owner) string {
	return o.Node + "|" + o.Addr + "|" + strconv.FormatInt(o.Epoch, 10)
}

// parseOwner decodes the Redis value back into an Owner.
func parseOwner(s string) (conversation.Owner, error) {
	parts := strings.Split(s, "|")
	if len(parts) != 3 {
		return conversation.Owner{}, fmt.Errorf("bad owner value %q", s)
	}
	epoch, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return conversation.Owner{}, err
	}
	return conversation.Owner{Node: parts[0], Addr: parts[1], Epoch: epoch}, nil
}

// ownerKey and epochKey name the two Redis keys per partition: the lease itself (expires)
// and a counter that only ever grows (never expires), the source of fencing epochs.
func ownerKey(p int) string { return "seq:owner:" + strconv.Itoa(p) }

// epochKey: see ownerKey.
func epochKey(p int) string { return "seq:epoch:" + strconv.Itoa(p) }

// acquireScript takes a free partition atomically: if nobody holds the lease, INCR the epoch
// counter and SET the lease with that epoch and a TTL. Doing check + INCR + SET in one Lua
// call means two cores racing for the same partition can't both win, and a loser never burns
// an epoch number.
var acquireScript = goredis.NewScript(`
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
local epoch = redis.call('INCR', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1] .. '|' .. epoch, 'PX', ARGV[2])
return epoch`)

// renewScript extends the lease only if it still holds OUR value. If the key expired and
// someone else took it, the values differ and renewal fails: we have lost the partition.
var renewScript = goredis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`)

// releaseScript deletes the lease only if it is still ours (graceful shutdown).
var releaseScript = goredis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`)

// fencedScript repairs the Redis epoch counter after Postgres refused our epoch. It raises
// seq:epoch:<p> to at least the epoch Postgres has seen, and deletes the lease if it is
// still ours, so the next acquire gets an epoch Postgres will accept.
var fencedScript = goredis.NewScript(`
local c = tonumber(redis.call('GET', KEYS[2]) or '0')
if c < tonumber(ARGV[2]) then redis.call('SET', KEYS[2], ARGV[2]) end
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
return 0`)

// NewLeases returns the Redis backend over rdb.
func NewLeases(rdb *goredis.Client) *Leases { return &Leases{rdb: rdb} }

var (
	_ appchat.LeaseBackend  = (*Leases)(nil)
	_ appchat.PeerDirectory = (*Leases)(nil)
)

// Leases is the Redis LeaseBackend and PeerDirectory: : seq:owner:<p> (expires) and seq:epoch:<p> (grows).
type Leases struct{ rdb *goredis.Client }

// acquire runs acquireScript; epoch 0 means someone else holds p.
func (b Leases) Acquire(ctx context.Context, p int, node, addr string) (int64, bool, error) {
	epoch, err := acquireScript.Run(ctx, b.rdb, []string{ownerKey(p), epochKey(p)},
		node+"|"+addr, appchat.LeaseTTL.Milliseconds()).Int64()
	return epoch, err == nil && epoch != 0, err
}

// renew runs renewScript.
func (b Leases) Renew(ctx context.Context, p int, me conversation.Owner) (bool, error) {
	n, err := renewScript.Run(ctx, b.rdb, []string{ownerKey(p)}, encodeOwner(me), appchat.LeaseTTL.Milliseconds()).Int()
	return err == nil && n == 1, err
}

// release runs releaseScript.
func (b Leases) Release(ctx context.Context, p int, me conversation.Owner) error {
	return releaseScript.Run(ctx, b.rdb, []string{ownerKey(p)}, encodeOwner(me)).Err()
}

// fenced runs fencedScript.
func (b Leases) Fence(ctx context.Context, p int, me conversation.Owner, seen int64) error {
	return fencedScript.Run(ctx, b.rdb, []string{ownerKey(p), epochKey(p)}, encodeOwner(me), seen).Err()
}

// owner reads seq:owner:<p>.
func (b Leases) Owner(ctx context.Context, p int) (conversation.Owner, bool, error) {
	v, err := b.rdb.Get(ctx, ownerKey(p)).Result()
	if errors.Is(err, goredis.Nil) {
		return conversation.Owner{}, false, nil
	}
	if err != nil {
		return conversation.Owner{}, false, err
	}
	o, err := parseOwner(v)
	return o, err == nil, err
}

// owners reads every lease in one MGET.
func (b Leases) Owners(ctx context.Context) ([]conversation.Owner, error) {
	keys := make([]string, conversation.Partitions)
	for p := range conversation.Partitions {
		keys[p] = ownerKey(p)
	}
	vals, err := b.rdb.MGet(ctx, keys...).Result()
	if err != nil {
		return nil, err
	}
	var out []conversation.Owner
	for _, v := range vals {
		if s, ok := v.(string); ok {
			if o, err := parseOwner(s); err == nil {
				out = append(out, o)
			}
		}
	}
	return out, nil
}
