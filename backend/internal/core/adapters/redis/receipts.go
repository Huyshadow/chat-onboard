package redis

import (
	"context"
	"sort"
	"strconv"
	"strings"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	goredis "github.com/redis/go-redis/v9"
)

// rcptKey holds one conversation's receipt cursors: field "d:<user>" (delivered) and
// "r:<user>" (read). Sharded by {conv}, unlike the rest of this package, because every reader
// of it asks about one conversation: the SYNC snapshot is a single HGETALL.
func rcptKey(conv int64) string { return "rcpt:{" + strconv.FormatInt(conv, 10) + "}" }

// cursorsScript max-merges both cursors of one user and returns {d_old, d_new, r_old, r_new}.
// Same CRDT as maxScript, but it reports the old values: the caller needs the range of seqs
// that just became delivered or read to know whom to tell.
var cursorsScript = goredis.NewScript(`
local out = {}
for n = 1, 2 do
  local field, v = ARGV[2*n-1], tonumber(ARGV[2*n])
  local cur = tonumber(redis.call('HGET', KEYS[1], field) or '0')
  if v > cur then redis.call('HSET', KEYS[1], field, v) end
  out[2*n-1] = cur
  out[2*n] = math.max(v, cur)
end
return out`)

// MoveReceipts merges user's delivered and read cursors for conv (0 = leave that cursor
// alone). Reading a message implies having it, so delivered is raised to at least read.
func (i *Inbox) MoveReceipts(ctx context.Context, user string, conv, delivered, read int64) (appchat.CursorMove, error) {
	delivered = max(delivered, read)
	r, err := cursorsScript.Run(ctx, i.rdb, []string{rcptKey(conv)},
		"d:"+user, delivered, "r:"+user, read).Int64Slice()
	if err != nil {
		return appchat.CursorMove{}, err
	}
	return appchat.CursorMove{DeliveredFrom: r[0], DeliveredTo: r[1], ReadFrom: r[2], ReadTo: r[3]}, nil
}

// Receipts returns every user's cursors in conv, sorted by user: the snapshot a SYNC carries
// to repair receipts a device missed while offline (decision 18).
func (i *Inbox) Receipts(ctx context.Context, conv int64) ([]chat.ReceiptState, error) {
	all, err := i.rdb.HGetAll(ctx, rcptKey(conv)).Result()
	if err != nil {
		return nil, err
	}
	return parseReceipts(conv, all), nil
}

// ReceiptsMany is Receipts for several conversations in one pipeline (one round trip), keyed by
// conversation: the receipt state a getDifference page carries (v1, spec §10 F2a). A
// conversation with no cursors is absent.
func (i *Inbox) ReceiptsMany(ctx context.Context, convs []int64) (map[int64][]chat.ReceiptState, error) {
	out := map[int64][]chat.ReceiptState{}
	if len(convs) == 0 {
		return out, nil
	}
	pipe := i.rdb.Pipeline()
	cmds := make([]*goredis.MapStringStringCmd, len(convs))
	for n, c := range convs {
		cmds[n] = pipe.HGetAll(ctx, rcptKey(c))
	}
	if _, err := pipe.Exec(ctx); err != nil {
		return nil, err
	}
	for n, c := range convs {
		if rc := parseReceipts(c, cmds[n].Val()); len(rc) > 0 {
			out[c] = rc
		}
	}
	return out, nil
}

// parseReceipts turns one rcpt hash into per-user cursors, sorted by user.
func parseReceipts(conv int64, all map[string]string) []chat.ReceiptState {
	by := map[string]*chat.ReceiptState{}
	for field, v := range all {
		kind, user, ok := strings.Cut(field, ":")
		if !ok {
			continue
		}
		r := by[user]
		if r == nil {
			r = &chat.ReceiptState{ConvID: conv, User: user}
			by[user] = r
		}
		n := toInt(v)
		if kind == "d" {
			r.DeliveredSeq = n
		} else {
			r.ReadSeq = n
		}
	}
	out := make([]chat.ReceiptState, 0, len(by))
	for _, r := range by {
		out = append(out, *r)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].User < out[b].User })
	return out
}
