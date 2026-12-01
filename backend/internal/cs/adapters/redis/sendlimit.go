package redis

import (
	"context"
	"time"

	goredis "github.com/redis/go-redis/v9"
)

// SendLimiter is the per-account SEND budget (Ruling R4): one fixed window per user in Redis,
// key rl:send:acct:{user}, shared by every device of the user on every CS. It is checked after
// the device's own token bucket, so one user with many devices still gets limit messages per
// window in all.
type SendLimiter struct {
	rdb    *goredis.Client
	limit  int
	window time.Duration
	key    func(user string) string
}

// DefaultAccountSendLimit is the per-account budget: 60 messages a second (Ruling R4), three
// devices at their full 20/s.
const DefaultAccountSendLimit = 60

// SendLimitKey names a user's window.
func SendLimitKey(user string) string { return "rl:send:acct:" + user }

// NewSendLimiter builds the limiter: limit messages per window.
func NewSendLimiter(rdb *goredis.Client, limit int, window time.Duration) *SendLimiter {
	return &SendLimiter{rdb: rdb, limit: limit, window: window, key: SendLimitKey}
}

// DefaultAccountReactLimit is the per-account react budget: 60 taps a second (v1/4, Ruling R3).
const DefaultAccountReactLimit = 60

// ReactLimitKey names a user's react window, separate from the SEND window so taps never starve
// messages.
func ReactLimitKey(user string) string { return "rl:react:acct:" + user }

// NewReactLimiter builds the per-account REACT limiter (Ruling R3): the same fixed window as the
// SEND limiter, in its own key rl:react:acct:{user}, counting taps.
func NewReactLimiter(rdb *goredis.Client, limit int, window time.Duration) *SendLimiter {
	return &SendLimiter{rdb: rdb, limit: limit, window: window, key: ReactLimitKey}
}

// sendLimitScript adds n to the window only if the total stays within the limit (all or none,
// like the device bucket), so a refused batch counts nothing. The first count of a window starts
// its expiry. A batch bigger than the whole limit passes an empty window (it could never pass
// otherwise). Returns {1, 0} or {0, ms left in the window}.
var sendLimitScript = goredis.NewScript(`
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local n = tonumber(ARGV[1])
if cur > 0 and cur + n > tonumber(ARGV[2]) then
  return {0, redis.call('PTTL', KEYS[1])}
end
local c = redis.call('INCRBY', KEYS[1], n)
if c == n then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
return {1, 0}`)

// Take spends n messages of user's window, all or none. When they don't fit it reports the time
// left in the window. A Redis failure lets the batch through: the device bucket still bounds it,
// and a limiter outage must not stop every send.
func (l *SendLimiter) Take(ctx context.Context, user string, n int) (bool, time.Duration) {
	res, err := sendLimitScript.Run(ctx, l.rdb, []string{l.key(user)}, n, l.limit, l.window.Milliseconds()).Int64Slice()
	if err != nil || len(res) != 2 {
		return true, 0
	}
	if res[0] == 1 {
		return true, 0
	}
	return false, max(time.Millisecond, time.Duration(res[1])*time.Millisecond)
}
