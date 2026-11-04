// Package registry is the Session Registry (artifact §2 node "Session Registry", §2b.4):
// the address book that answers "which Connection Server holds user X's device Y right now?"
//
// It is a HINT, not the truth. An entry can be stale for up to TTL after a CS dies. Fan-out
// treats a miss or a stale entry the same way: the message is already durable, so the device
// will get it by SYNC when it reconnects. Nothing in the design trusts this map for
// correctness, only for latency.
package registry

import (
	"context"
	"time"

	"github.com/redis/go-redis/v9"
)

// TTL is how long an entry survives without a heartbeat. The client PINGs every 10s and the
// CS refreshes on each PING, so 30s tolerates two lost heartbeats before the entry expires.
const TTL = 30 * time.Second

// Session is one connected device and the CS node holding its socket.
type Session struct {
	Device string
	Node   string
}

// Registry wraps the Redis client. One HASH per user: sess:{user} → {device: node}.
type Registry struct {
	rdb *redis.Client
}

// New builds a Registry on an existing Redis client (shared with other packages).
func New(rdb *redis.Client) *Registry {
	return &Registry{rdb: rdb}
}

// key builds sess:{user}. The braces are a Redis Cluster hash tag: every key with {bob}
// lands on the same shard, so inbox, cursor and session ops for one user stay single-shard.
func key(user string) string {
	return "sess:{" + user + "}"
}

// Register records that this device is on this node and (re)starts the TTL. The CS calls it
// on HELLO: a new socket claims the device, whichever CS held it before (edge ③). PINGs call
// Refresh instead (ZL-M6).
//
// Trade-off: EXPIRE applies to the whole hash, so an active phone keeps a dead laptop's
// entry alive. Real systems store one key per device or a timestamp per field; for a
// teaching clone the stale entry only costs one wasted PUBLISH.
func (r *Registry) Register(ctx context.Context, user, device, node string) error {
	pipe := r.rdb.TxPipeline()
	pipe.HSet(ctx, key(user), device, node)
	pipe.Expire(ctx, key(user), TTL)
	_, err := pipe.Exec(ctx)
	return err
}

// refreshScript sets the field only if it is absent or already points at this node, then
// restarts the TTL (ZL-M6). It is the heartbeat half of Register: it keeps an entry alive and
// restores one that expired, but it can't take a device away from the CS that claimed it later.
var refreshScript = redis.NewScript(`
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if cur and cur ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`)

// Refresh is the PING-time heartbeat (edge ③). Unlike Register it never overwrites another
// node's claim: a late PING from an old socket must not pull a device back from its new CS
// (audit C5).
func (r *Registry) Refresh(ctx context.Context, user, device, node string) error {
	return refreshScript.Run(ctx, r.rdb, []string{key(user)}, device, node, TTL.Milliseconds()).Err()
}

// unregisterScript deletes the field only if it still points at the caller's node. Without
// the compare, a slow cleanup on the old CS would erase the device's fresh entry on the new
// CS (a classic "delete what you don't own" race). Doing it in Lua makes check+delete atomic.
var unregisterScript = redis.NewScript(`
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
  return redis.call('HDEL', KEYS[1], ARGV[1])
end
return 0`)

// Unregister removes the device's entry when its socket closes, but only if this node still
// owns it.
func (r *Registry) Unregister(ctx context.Context, user, device, node string) error {
	return unregisterScript.Run(ctx, r.rdb, []string{key(user)}, device, node).Err()
}

// Lookup returns every device of the user that is believed to be connected (edge ⑩).
// An empty result means "send it to the inbox and let them SYNC later", not an error.
func (r *Registry) Lookup(ctx context.Context, user string) ([]Session, error) {
	return Sessions(r.rdb.HGetAll(ctx, key(user)))
}

// QueueLookup is Lookup queued on a pipeline (ZL-M6): fan-out looks up every member in the same
// round trip as their inbox bumps. Read the answer with Sessions after Exec.
func (r *Registry) QueueLookup(ctx context.Context, pipe redis.Pipeliner, user string) *redis.MapStringStringCmd {
	return pipe.HGetAll(ctx, key(user))
}

// Sessions decodes a Lookup answer.
func Sessions(cmd *redis.MapStringStringCmd) ([]Session, error) {
	m, err := cmd.Result()
	if err != nil {
		return nil, err
	}
	out := make([]Session, 0, len(m))
	for device, node := range m {
		out = append(out, Session{Device: device, Node: node})
	}
	return out, nil
}
