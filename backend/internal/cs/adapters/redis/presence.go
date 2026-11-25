// Package redis is the CS's half of the Session Registry (artifact §2 node "Session Registry",
// §2b.4) and its delivery channel: Presence records which Connection Server holds user X's device
// Y, and Subscriber reads this node's pub/sub channel. The core reads the same records through
// core/adapters/redis.Presence; both sides name the key, the TTL and the channel in
// contract/presence.
//
// It is a HINT, not the truth. An entry can be stale for up to presence.TTL after a CS dies.
// Fan-out treats a miss or a stale entry the same way: the message is already durable, so the
// device will get it by SYNC when it reconnects. Nothing in the design trusts this map for
// correctness, only for latency.
package redis

import (
	"context"

	"github.com/huydang/backend/internal/contract/presence"
	goredis "github.com/redis/go-redis/v9"
)

// Presence wraps the Redis client. One HASH per user: sess:{user} → {device: node}.
type Presence struct {
	rdb *goredis.Client
}

// NewPresence builds a Presence on an existing Redis client (shared with other packages).
func NewPresence(rdb *goredis.Client) *Presence {
	return &Presence{rdb: rdb}
}

// Register records that this device is on this node and (re)starts the TTL. The CS calls it
// on HELLO: a new socket claims the device, whichever CS held it before (edge ③). PINGs call
// Refresh instead (ZL-M6).
//
// Trade-off: EXPIRE applies to the whole hash, so an active phone keeps a dead laptop's
// entry alive. Real systems store one key per device or a timestamp per field; for a
// teaching clone the stale entry only costs one wasted PUBLISH.
func (r *Presence) Register(ctx context.Context, user, device, node string) error {
	pipe := r.rdb.TxPipeline()
	pipe.HSet(ctx, presence.SessionsKey(user), device, node)
	pipe.Expire(ctx, presence.SessionsKey(user), presence.TTL)
	_, err := pipe.Exec(ctx)
	return err
}

// refreshScript sets the field only if it is absent or already points at this node, then
// restarts the TTL (ZL-M6). It is the heartbeat half of Register: it keeps an entry alive and
// restores one that expired, but it can't take a device away from the CS that claimed it later.
//
// v2: it also returns the device's queue head (KEYS[2], same {user} slot), so the PONG carries
// last_action_id from the same round trip.
var refreshScript = goredis.NewScript(`
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if not cur or cur == ARGV[2] then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
end
return tonumber(redis.call('GET', KEYS[2]) or '0')`)

// Refresh is the PING-time heartbeat (edge ③). Unlike Register it never overwrites another
// node's claim: a late PING from an old socket must not pull a device back from its new CS
// (audit C5). It returns the device's queue head (0 when unknown).
func (r *Presence) Refresh(ctx context.Context, user, device, node string) (int64, error) {
	return refreshScript.Run(ctx, r.rdb, []string{presence.SessionsKey(user), presence.HeadKey(user, device)},
		device, node, presence.TTL.Milliseconds()).Int64()
}

// unregisterScript deletes the field only if it still points at the caller's node. Without
// the compare, a slow cleanup on the old CS would erase the device's fresh entry on the new
// CS (a classic "delete what you don't own" race). Doing it in Lua makes check+delete atomic.
var unregisterScript = goredis.NewScript(`
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
  return redis.call('HDEL', KEYS[1], ARGV[1])
end
return 0`)

// Unregister removes the device's entry when its socket closes, but only if this node still
// owns it.
func (r *Presence) Unregister(ctx context.Context, user, device, node string) error {
	return unregisterScript.Run(ctx, r.rdb, []string{presence.SessionsKey(user)}, device, node).Err()
}
