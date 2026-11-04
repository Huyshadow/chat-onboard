package sequencer

import (
	"context"
	"fmt"
	"strings"

	"github.com/redis/go-redis/v9"
)

// peersKey is the live-core directory (ZL-M6): a sorted set whose members are "node|addr|mode"
// and whose scores are the moment (unix ms) each entry stops counting. Every core re-adds itself
// on every lease tick, so a core that dies drops out one LeaseTTL later, the same time its leases
// expire. One key, read in one command, is all fair share needs: "how many of us are there?"
const peersKey = "seq:cores"

// Peer is one live core as it announced itself.
type Peer struct {
	Node string
	Addr string
	Mode string // bus mode: "direct" or "kafka"
}

// member encodes p as its sorted-set member.
func (p Peer) member() string { return p.Node + "|" + p.Addr + "|" + p.Mode }

// parsePeer decodes a sorted-set member back into a Peer.
func parsePeer(s string) (Peer, error) {
	parts := strings.Split(s, "|")
	if len(parts) != 3 {
		return Peer{}, fmt.Errorf("bad peer %q", s)
	}
	return Peer{Node: parts[0], Addr: parts[1], Mode: parts[2]}, nil
}

// self is this core's own directory entry.
func (l *Leases) self() Peer { return Peer{Node: l.node, Addr: l.addr, Mode: l.Mode} }

// redisNowMs is the Lua snippet every directory script starts with: Redis' own clock in ms.
// Until ZL-M7 (A20) the scores came from each core's wall clock, so on two machines whose clocks
// disagree by more than LeaseTTL one core's fresh entry already looked expired to the other and
// fair share miscounted (README known limit). One clock, the one every core reads through
// Redis, makes skew between cores irrelevant, the same reason lease TTLs use PX.
const redisNowMs = `local t = redis.call('TIME') local now = t[1] * 1000 + math.floor(t[2] / 1000) `

// heartbeatScript adds ARGV[1] with score now+ARGV[2] ms and prunes entries that ran out.
var heartbeatScript = redis.NewScript(redisNowMs + `
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
return 1`)

// livePeersScript lists the entries whose score is still in the future.
var livePeersScript = redis.NewScript(redisNowMs + `
return redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. now, '+inf')`)

// Heartbeat (re)announces this core for one more LeaseTTL and prunes entries that ran out, in
// one script, timed by Redis' clock. Leases.Tick calls it every RenewEvery.
func (l *Leases) Heartbeat(ctx context.Context) error {
	return heartbeatScript.Run(ctx, l.rdb, []string{peersKey}, l.self().member(), LeaseTTL.Milliseconds()).Err()
}

// LivePeers lists every core whose entry has not run out, this one included once it has ticked.
func (l *Leases) LivePeers(ctx context.Context) ([]Peer, error) {
	ms, err := livePeersScript.Run(ctx, l.rdb, []string{peersKey}).StringSlice()
	if err != nil {
		return nil, err
	}
	out := make([]Peer, 0, len(ms))
	for _, m := range ms {
		if p, err := parsePeer(m); err == nil {
			out = append(out, p)
		}
	}
	return out, nil
}

// leave removes this core from the directory (graceful shutdown), so the others raise their
// share at once instead of one LeaseTTL later.
func (l *Leases) leave(ctx context.Context) error {
	return l.rdb.ZRem(ctx, peersKey, l.self().member()).Err()
}

// shares is the fair share of Partitions among n live cores: every core should hold at least
// floor and at most ceil. 16 over 3 is 5..6, which settles as 6/5/5.
func shares(n int) (floor, ceil int) {
	n = max(n, 1)
	return Partitions / n, (Partitions + n - 1) / n
}

// Claim checks, before this core starts, that no live core already uses its node name at a
// different address, and that every live core runs the same bus mode (ZL-M6, audits A4 and A3).
// Two cores sharing a name would both renew leases stored as "name|addr|epoch" and answer
// "retry" to each other forever; a direct core next to a kafka core silently loses messages
// from the counter and replay. Both used to be "not supported"; now they refuse to start. An
// entry with this core's own name AND address is its previous life (a kill -9 a moment ago) and
// is ignored, whatever mode it ran in.
func (l *Leases) Claim(ctx context.Context) error {
	peers, err := l.LivePeers(ctx)
	if err != nil {
		return err
	}
	for _, p := range peers {
		if p.Node == l.node && p.Addr == l.addr {
			continue
		}
		if p.Node == l.node {
			return fmt.Errorf("core name %q is already used by a live core at %s; pick another --node", l.node, p.Addr)
		}
		if p.Mode != l.Mode {
			return fmt.Errorf("core %s runs --bus %s and this one --bus %s; mixed bus modes are not supported (README: Switching modes)", p.Node, p.Mode, l.Mode)
		}
	}
	return nil
}
