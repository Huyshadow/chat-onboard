// Read-cursor and receipt store (artifact §2 node "Inbox và Cursor store", §2b.7). It keeps
// tiny, hot, per-user state:
//
//	read:{user}:{conv}  STRING read seq, one value shared by all devices
//	rcpt:{conv}         HASH   every member's delivered and read cursors (receipts.go)
//
// v1/1 (review M3): the per-user inbox pointers (inbox:{user} ZSET, inbox_last:{user} HASH) are
// gone. Nothing read them once /inbox went away: the client's chat list and unread counts come
// from getDifference and its own store. Leftover keys from older builds are simply never read.
// Everything here can be rebuilt from Postgres, so losing it costs freshness, not messages.
// Losing the WHOLE Redis also loses the Sequencer's epoch counter; the ownership manager's
// Fenced repairs that from Postgres on the first fenced write.
package redis

import (
	"context"
	"strconv"

	goredis "github.com/redis/go-redis/v9"
)

// Inbox is the Redis read-cursor and receipt store.
type Inbox struct {
	rdb *goredis.Client
}

// NewInbox builds an Inbox on an existing Redis client.
func NewInbox(rdb *goredis.Client) *Inbox {
	return &Inbox{rdb: rdb}
}

// readKey is user's read cursor in conv. It carries the {user} hash tag, so in Redis Cluster
// all of one user's cursors live on one shard; one key per (user, conv) keeps MarkRead a
// single-key atomic Lua call.
func readKey(user string, conv int64) string {
	return "read:{" + user + "}:" + strconv.FormatInt(conv, 10)
}

// maxScript is the whole "CRDT" of read receipts (artifact §5): store the new value only if
// it is bigger. Merging by max converges no matter what order READs arrive in, which is why
// we sync a cursor ("read up to 10") instead of events ("read message X").
var maxScript = goredis.NewScript(`
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if tonumber(ARGV[1]) > cur then
  redis.call('SET', KEYS[1], ARGV[1])
  return 1
end
return 0`)

// QueueMarkRead is MarkRead queued on a pipeline: fan-out moves the sender's cursor in the same
// round trip as its session lookups. The script goes as EVAL, not EVALSHA: Script.Run's
// "NOSCRIPT, then EVAL" fallback needs the answer before the next command, which a pipeline
// only has after Exec. Errors surface on the queued command after Exec.
func (i *Inbox) QueueMarkRead(ctx context.Context, pipe goredis.Pipeliner, user string, convID, seq int64) {
	maxScript.Eval(ctx, pipe, []string{readKey(user, convID)}, seq)
}

// MarkRead moves the user's read cursor for conv forward to seq (never backward). The cursor
// belongs to the USER, so reading on the phone clears the badge on the laptop too.
func (i *Inbox) MarkRead(ctx context.Context, user string, convID, seq int64) error {
	return maxScript.Run(ctx, i.rdb, []string{readKey(user, convID)}, seq).Err()
}

// toInt converts a Redis reply (string or nil for a missing key) to int64, treating
// missing as 0: "never read" and "read up to seq 0" mean the same thing.
func toInt(v any) int64 {
	s, ok := v.(string)
	if !ok {
		return 0
	}
	n, _ := strconv.ParseInt(s, 10, 64)
	return n
}
