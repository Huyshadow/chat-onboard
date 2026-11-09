package redis

import (
	"context"
	"fmt"
	"strings"

	goredis "github.com/redis/go-redis/v9"

	appchat "github.com/huydang/backend/internal/core/application/chat"
)

// peersKey is the live-core directory (ZL-M6): a sorted set whose members are "node|addr"
// and whose scores are the moment (unix ms) each entry stops counting. Every core re-adds itself
// on every lease tick, so a core that dies drops out one LeaseTTL later, the same time its leases
// expire. One key, read in one command, is all fair share needs: "how many of us are there?"
const peersKey = "seq:cores"

// member encodes p as its sorted-set member.
func member(p appchat.Peer) string { return p.Node + "|" + p.Addr }

// parsePeer decodes a sorted-set member back into a Peer. It also accepts the three-field form
// "node|addr|mode" that builds from before the bus modes were removed wrote, ignoring the third
// field, so a core restarting next to an old entry does not fail with "bad peer" until that entry
// expires one LeaseTTL later.
func parsePeer(s string) (appchat.Peer, error) {
	parts := strings.Split(s, "|")
	if len(parts) != 2 && len(parts) != 3 {
		return appchat.Peer{}, fmt.Errorf("bad peer %q", s)
	}
	return appchat.Peer{Node: parts[0], Addr: parts[1]}, nil
}

// redisNowMs is the Lua snippet every directory script starts with: Redis' own clock in ms.
// Until ZL-M7 (A20) the scores came from each core's wall clock, so on two machines whose clocks
// disagree by more than LeaseTTL one core's fresh entry already looked expired to the other and
// fair share miscounted (README known limit). One clock, the one every core reads through
// Redis, makes skew between cores irrelevant, the same reason lease TTLs use PX.
const redisNowMs = `local t = redis.call('TIME') local now = t[1] * 1000 + math.floor(t[2] / 1000) `

// heartbeatScript adds ARGV[1] with score now+ARGV[2] ms and prunes entries that ran out.
var heartbeatScript = goredis.NewScript(redisNowMs + `
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
return 1`)

// livePeersScript lists the entries whose score is still in the future.
var livePeersScript = goredis.NewScript(redisNowMs + `
return redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. now, '+inf')`)

// Heartbeat (re)announces self for one more LeaseTTL and prunes entries that ran out, in one
// script, timed by Redis' clock. OwnershipManager.Tick calls it every RenewEvery.
func (b Leases) Heartbeat(ctx context.Context, self appchat.Peer) error {
	return heartbeatScript.Run(ctx, b.rdb, []string{peersKey}, member(self), appchat.LeaseTTL.Milliseconds()).Err()
}

// LivePeers lists every core whose entry has not run out, this one included once it has ticked.
func (b Leases) LivePeers(ctx context.Context) ([]appchat.Peer, error) {
	ms, err := livePeersScript.Run(ctx, b.rdb, []string{peersKey}).StringSlice()
	if err != nil {
		return nil, err
	}
	out := make([]appchat.Peer, 0, len(ms))
	for _, m := range ms {
		if p, err := parsePeer(m); err == nil {
			out = append(out, p)
		}
	}
	return out, nil
}

// Leave removes this core from the directory (graceful shutdown), so the others raise their
// share at once instead of one LeaseTTL later.
func (b Leases) Leave(ctx context.Context, self appchat.Peer) error {
	return b.rdb.ZRem(ctx, peersKey, member(self)).Err()
}
