package inbox

import (
	"context"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/redis/go-redis/v9"
)

// rcptKey holds one conversation's receipt cursors: field "d:<user>" (delivered) and
// "r:<user>" (read). Sharded by {conv}, unlike the rest of this package, because every reader
// of it asks about one conversation: the SYNC snapshot is a single HGETALL.
func rcptKey(conv int64) string { return "rcpt:{" + strconv.FormatInt(conv, 10) + "}" }

// cursorsScript max-merges both cursors of one user and returns {d_old, d_new, r_old, r_new}.
// Same CRDT as maxScript, but it reports the old values: the caller needs the range of seqs
// that just became delivered or read to know whom to tell.
var cursorsScript = redis.NewScript(`
local out = {}
for n = 1, 2 do
  local field, v = ARGV[2*n-1], tonumber(ARGV[2*n])
  local cur = tonumber(redis.call('HGET', KEYS[1], field) or '0')
  if v > cur then redis.call('HSET', KEYS[1], field, v) end
  out[2*n-1] = cur
  out[2*n] = math.max(v, cur)
end
return out`)

// CursorMove is what one MoveReceipts call did to a user's two cursors. A cursor that didn't
// move has From == To.
type CursorMove struct {
	DeliveredFrom, DeliveredTo int64
	ReadFrom, ReadTo           int64
}

// Moved reports whether either cursor went forward.
func (m CursorMove) Moved() bool { return m.DeliveredTo > m.DeliveredFrom || m.ReadTo > m.ReadFrom }

// Range is (lo, hi]: every seq that became delivered or read in this move. Only meaningful
// when Moved.
func (m CursorMove) Range() (lo, hi int64) {
	lo = math.MaxInt64
	if m.DeliveredTo > m.DeliveredFrom {
		lo, hi = m.DeliveredFrom, m.DeliveredTo
	}
	if m.ReadTo > m.ReadFrom {
		lo, hi = min(lo, m.ReadFrom), max(hi, m.ReadTo)
	}
	return lo, hi
}

// MoveReceipts merges user's delivered and read cursors for conv (0 = leave that cursor
// alone). Reading a message implies having it, so delivered is raised to at least read.
func (i *Inbox) MoveReceipts(ctx context.Context, user string, conv, delivered, read int64) (CursorMove, error) {
	delivered = max(delivered, read)
	r, err := cursorsScript.Run(ctx, i.rdb, []string{rcptKey(conv)},
		"d:"+user, delivered, "r:"+user, read).Int64Slice()
	if err != nil {
		return CursorMove{}, err
	}
	return CursorMove{r[0], r[1], r[2], r[3]}, nil
}

// Receipts returns every user's cursors in conv, sorted by user: the snapshot a SYNC carries
// to repair receipts a device missed while offline (decision 18).
func (i *Inbox) Receipts(ctx context.Context, conv int64) ([]proto.ReceiptMsg, error) {
	all, err := i.rdb.HGetAll(ctx, rcptKey(conv)).Result()
	if err != nil {
		return nil, err
	}
	by := map[string]*proto.ReceiptMsg{}
	for field, v := range all {
		kind, user, ok := strings.Cut(field, ":")
		if !ok {
			continue
		}
		r := by[user]
		if r == nil {
			r = &proto.ReceiptMsg{ConvID: conv, User: user}
			by[user] = r
		}
		n := toInt(v)
		if kind == "d" {
			r.DeliveredSeq = n
		} else {
			r.ReadSeq = n
		}
	}
	out := make([]proto.ReceiptMsg, 0, len(by))
	for _, r := range by {
		out = append(out, *r)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].User < out[b].User })
	return out, nil
}
