// Inbox + Cursor store (artifact §2 node "Inbox và Cursor store",
// §2b.7). It keeps tiny, hot, per-USER state, which is why it is sharded by user while the
// Conversation Log is sharded by conversation:
//
//	inbox:{user}        ZSET  conv_id scored by the time of its last message   → sidebar order
//	inbox_last:{user}   HASH  conv_id → newest server_id                       → "is there news?"
//	read:{user}:{conv}  STRING read server_id, one value shared by all devices → badge
//
// Everything here is a POINTER (conv_id, server_id). Message bodies live once, in Postgres. That is
// "fan-out on write of pointers, fan-out on read of payloads" from artifact §4.4.
// All of it can be rebuilt from the Log, so losing this data costs freshness (stale badges,
// a sidebar that needs a rebuild), not messages. Losing the WHOLE Redis also loses the
// device queue heads the PONG reads; the next drain of each device writes its head again.
package redis

import (
	"context"
	"strconv"

	"github.com/huydang/backend/internal/domain/chat"
	goredis "github.com/redis/go-redis/v9"
)

// Inbox is the Redis inbox and read-cursor store.
type Inbox struct {
	rdb *goredis.Client
}

// NewInbox builds an Inbox on an existing Redis client.
func NewInbox(rdb *goredis.Client) *Inbox {
	return &Inbox{rdb: rdb}
}

// inboxKey, lastKey and readKey build the per-user keys. Every key carries the {user} hash
// tag, so in Redis Cluster all of one user's inbox state lives on one shard and the
// multi-key reads in List never fan out across shards.
func inboxKey(user string) string { return "inbox:{" + user + "}" }

// lastKey: see inboxKey.
func lastKey(user string) string { return "inbox_last:{" + user + "}" }

// readKey: see inboxKey. One key per (user, conv) so MarkRead is a single-key atomic Lua call.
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

// hashMaxScript is the same max-merge for one field of a hash (inbox_last). Fan-out is
// at-least-once, so a replayed old pointer must never move the newest id backwards.
var hashMaxScript = goredis.NewScript(`
local cur = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
if tonumber(ARGV[2]) > cur then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
end
return 0`)

// Bump records "conv has a message with server_id, sent at ts" in the user's inbox (edge ⑫). It runs
// once per member per message: this is the write amplification a 1,000-member community
// pays, and why it must stay a few bytes per member.
// ZADD GT only raises the score, so a late replay can't push a conversation down the list.
func (i *Inbox) Bump(ctx context.Context, user string, convID, serverID, ts int64) error {
	conv := strconv.FormatInt(convID, 10)
	if err := i.rdb.ZAddGT(ctx, inboxKey(user), goredis.Z{Score: float64(ts), Member: conv}).Err(); err != nil {
		return err
	}
	return hashMaxScript.Run(ctx, i.rdb, []string{lastKey(user)}, conv, serverID).Err()
}

// QueueBump is Bump queued on a pipeline (ZL-M6, audit P1): fan-out bumps every member in one
// round trip instead of two per member. The script goes as EVAL, not EVALSHA: Script.Run's
// "NOSCRIPT, then EVAL" fallback needs the answer before the next command, which a pipeline
// only has after Exec. Errors surface on the queued commands after Exec.
func (i *Inbox) QueueBump(ctx context.Context, pipe goredis.Pipeliner, user string, convID, serverID, ts int64) {
	conv := strconv.FormatInt(convID, 10)
	pipe.ZAddGT(ctx, inboxKey(user), goredis.Z{Score: float64(ts), Member: conv})
	hashMaxScript.Eval(ctx, pipe, []string{lastKey(user)}, conv, serverID)
}

// QueueMarkRead is MarkRead queued on a pipeline (see QueueBump).
func (i *Inbox) QueueMarkRead(ctx context.Context, pipe goredis.Pipeliner, user string, convID, id int64) {
	maxScript.Eval(ctx, pipe, []string{readKey(user, convID)}, id)
}

// MarkRead moves the user's read cursor for conv forward to a server_id (never backward). The cursor
// belongs to the USER, so reading on the phone clears the badge on the laptop too.
func (i *Inbox) MarkRead(ctx context.Context, user string, convID, id int64) error {
	return maxScript.Run(ctx, i.rdb, []string{readKey(user, convID)}, id).Err()
}

// List returns the most recent conversations with unread counts: everything the sidebar
// needs in one round of reads, without touching a single message body (SYNC_CONVERSATIONS).
func (i *Inbox) List(ctx context.Context, user string, limit int) ([]chat.InboxItem, error) {
	convs, err := i.rdb.ZRevRange(ctx, inboxKey(user), 0, int64(limit-1)).Result()
	if err != nil || len(convs) == 0 {
		return nil, err
	}
	lasts, err := i.rdb.HMGet(ctx, lastKey(user), convs...).Result()
	if err != nil {
		return nil, err
	}
	readKeys := make([]string, len(convs))
	items := make([]chat.InboxItem, len(convs))
	for n, c := range convs {
		id, _ := strconv.ParseInt(c, 10, 64)
		items[n].ConvID = id
		items[n].LastServerID = toInt(lasts[n])
		readKeys[n] = readKey(user, id)
	}
	reads, err := i.rdb.MGet(ctx, readKeys...).Result()
	if err != nil {
		return nil, err
	}
	for n := range items {
		items[n].ReadID = toInt(reads[n]) // Unread is counted by the InboxService (ids are sparse)
	}
	return items, nil
}

// toInt converts a Redis reply (string or nil for a missing key) to int64, treating
// missing as 0: "never read" and "read up to id 0" mean the same thing.
func toInt(v any) int64 {
	s, ok := v.(string)
	if !ok {
		return 0
	}
	n, _ := strconv.ParseInt(s, 10, 64)
	return n
}
