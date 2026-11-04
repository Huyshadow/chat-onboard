package sequencer

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Lease timing (artifact §2b.6 uses etcd with a 10s lease; Redis with 3s keeps the demo
// snappy). Renewing every 1s against a 3s TTL means two missed renewals still keep the lease.
// Failover time after a crash is roughly LeaseTTL + RenewEvery.
const (
	LeaseTTL   = 3 * time.Second
	RenewEvery = 1 * time.Second
)

// Owner is what the lease key stores: who owns the partition, where to reach it, and the
// fencing epoch it was granted.
type Owner struct {
	Node  string
	Addr  string
	Epoch int64
}

// String encodes Owner as "node|addr|epoch", the exact value stored in Redis. Renew and
// release compare this whole string, so a new owner (different epoch) never matches.
func (o Owner) String() string {
	return o.Node + "|" + o.Addr + "|" + strconv.FormatInt(o.Epoch, 10)
}

// parseOwner decodes the Redis value back into an Owner.
func parseOwner(s string) (Owner, error) {
	parts := strings.Split(s, "|")
	if len(parts) != 3 {
		return Owner{}, fmt.Errorf("bad owner value %q", s)
	}
	epoch, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return Owner{}, err
	}
	return Owner{Node: parts[0], Addr: parts[1], Epoch: epoch}, nil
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
var acquireScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
local epoch = redis.call('INCR', KEYS[2])
redis.call('SET', KEYS[1], ARGV[1] .. '|' .. epoch, 'PX', ARGV[2])
return epoch`)

// renewScript extends the lease only if it still holds OUR value. If the key expired and
// someone else took it, the values differ and renewal fails: we have lost the partition.
var renewScript = redis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`)

// releaseScript deletes the lease only if it is still ours (graceful shutdown).
var releaseScript = redis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`)

// fencedScript repairs the Redis epoch counter after Postgres refused our epoch. It raises
// seq:epoch:<p> to at least the epoch Postgres has seen, and deletes the lease if it is
// still ours, so the next acquire gets an epoch Postgres will accept.
var fencedScript = redis.NewScript(`
local c = tonumber(redis.call('GET', KEYS[2]) or '0')
if c < tonumber(ARGV[2]) then redis.call('SET', KEYS[2], ARGV[2]) end
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
return 0`)

// leaseBackend is where partition leases live (ZL-M8 A16). Two implementations exist, which is
// what justifies an interface in a repo that otherwise has none: redisBackend (this file, the Lua
// scripts below; a single node, so its epoch counter can be lost and is repaired from Postgres)
// and etcdBackend (etcd.go; Raft-replicated, its revision is a linearizable, ever-growing epoch).
// Everything above it (fair share, hand-off, the router's use) is the same for both, and so is
// the safety argument: Postgres refuses any write with an older epoch.
type leaseBackend interface {
	acquire(ctx context.Context, p int, node, addr string) (epoch int64, ok bool, err error)
	renew(ctx context.Context, p int, me Owner) (bool, error)
	release(ctx context.Context, p int, me Owner) error
	fenced(ctx context.Context, p int, me Owner, seen int64) error
	owner(ctx context.Context, p int) (Owner, bool, error)
	owners(ctx context.Context) ([]Owner, error) // the current owner of every held partition
}

// redisBackend keeps leases in Redis: seq:owner:<p> (expires) and seq:epoch:<p> (grows).
type redisBackend struct{ rdb *redis.Client }

// acquire runs acquireScript; epoch 0 means someone else holds p.
func (b redisBackend) acquire(ctx context.Context, p int, node, addr string) (int64, bool, error) {
	epoch, err := acquireScript.Run(ctx, b.rdb, []string{ownerKey(p), epochKey(p)},
		node+"|"+addr, LeaseTTL.Milliseconds()).Int64()
	return epoch, err == nil && epoch != 0, err
}

// renew runs renewScript.
func (b redisBackend) renew(ctx context.Context, p int, me Owner) (bool, error) {
	n, err := renewScript.Run(ctx, b.rdb, []string{ownerKey(p)}, me.String(), LeaseTTL.Milliseconds()).Int()
	return err == nil && n == 1, err
}

// release runs releaseScript.
func (b redisBackend) release(ctx context.Context, p int, me Owner) error {
	return releaseScript.Run(ctx, b.rdb, []string{ownerKey(p)}, me.String()).Err()
}

// fenced runs fencedScript.
func (b redisBackend) fenced(ctx context.Context, p int, me Owner, seen int64) error {
	return fencedScript.Run(ctx, b.rdb, []string{ownerKey(p), epochKey(p)}, me.String(), seen).Err()
}

// owner reads seq:owner:<p>.
func (b redisBackend) owner(ctx context.Context, p int) (Owner, bool, error) {
	v, err := b.rdb.Get(ctx, ownerKey(p)).Result()
	if errors.Is(err, redis.Nil) {
		return Owner{}, false, nil
	}
	if err != nil {
		return Owner{}, false, err
	}
	o, err := parseOwner(v)
	return o, err == nil, err
}

// owners reads every lease in one MGET.
func (b redisBackend) owners(ctx context.Context) ([]Owner, error) {
	keys := make([]string, Partitions)
	for p := range Partitions {
		keys[p] = ownerKey(p)
	}
	vals, err := b.rdb.MGet(ctx, keys...).Result()
	if err != nil {
		return nil, err
	}
	var out []Owner
	for _, v := range vals {
		if s, ok := v.(string); ok {
			if o, err := parseOwner(s); err == nil {
				out = append(out, o)
			}
		}
	}
	return out, nil
}

// Leases manages this core's ownership of Sequencer partitions.
type Leases struct {
	rdb     *redis.Client // the live-core directory (peers.go) is always in Redis
	backend leaseBackend  // where the leases themselves live (ZL-M8: Redis or etcd)
	node    string
	addr    string
	onLost  func(p int)

	// Mode is the bus mode this core announces to its peers ("direct" or "kafka"), so a core
	// started in the other mode can refuse to run next to it (ZL-M6).
	Mode string

	mu   sync.Mutex
	held map[int]int64 // partition → epoch we were granted
	ceil int           // most partitions this core should hold, from the last tick (ZL-M6)

	handedOff map[int]time.Time // partition → when this core gave it away for rebalancing

	// wall is this core's clock (time.Now; a test skews it). It may only time LOCAL things, like
	// the handedOff cool-down: anything another process compares (lease TTLs, the seq:cores
	// directory) uses Redis' clock, so skew between machines can't change who counts as alive
	// (ZL-M7 A20, handbook ch10 "clocks").
	wall func() time.Time
}

// me is this core as the owner of a lease granted under epoch: what renew, release and fenced
// compare against. One place builds it, so no backend ever compares against a different one.
func (l *Leases) me(epoch int64) Owner {
	return Owner{Node: l.node, Addr: l.addr, Epoch: epoch}
}

// NewLeases builds the lease manager. addr is how other cores reach this one (forwarding a
// SEND to the owner). onLost is called when a partition slips away (may be nil in tests).
func NewLeases(rdb *redis.Client, node, addr string, onLost func(p int)) *Leases {
	return newLeases(rdb, redisBackend{rdb}, node, addr, onLost)
}

// newLeases builds a lease manager over any backend.
func newLeases(rdb *redis.Client, b leaseBackend, node, addr string, onLost func(p int)) *Leases {
	return &Leases{rdb: rdb, backend: b, node: node, addr: addr, onLost: onLost, held: map[int]int64{}, ceil: Partitions, handedOff: map[int]time.Time{}, Mode: "direct", wall: time.Now}
}

// Run ticks every RenewEvery until ctx is cancelled. Call it in its own goroutine.
func (l *Leases) Run(ctx context.Context) {
	t := time.NewTicker(RenewEvery)
	defer t.Stop()
	l.Tick(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			l.Tick(ctx)
		}
	}
}

// Tick does one pass: renew what we hold, announce ourselves, then move toward our fair share
// (ZL-M6, audit A1). Until ZL-M5 Tick was greedy: whichever core started first took all 16
// partitions and nothing ever gave one back, so after any restart one core sequenced everything
// and the other only forwarded. Now, with n live cores and a share of floor..ceil (shares):
//
//  1. more than ceil: hand the surplus back, highest partition first, and stop there;
//  2. above floor while a live peer is below it (8/8 + a newcomer settles at 6/6/4 otherwise:
//     nothing free, nobody above ceil): hand over one partition per tick;
//  3. fewer than floor: take free partitions up to floor;
//  4. at floor but below ceil: take at most ONE more free partition per tick, so the remainder
//     (16 % n) is spread one by one instead of all landing on whoever ticks first.
//
// Handing a partition over is safe without any coordination BECAUSE of fencing: the new owner's
// epoch is higher, and Postgres refuses any late write of ours. Releasing instead of waiting for
// the TTL only turns the new owner's first seconds of "retry" into an immediate takeover.
func (l *Leases) Tick(ctx context.Context) {
	for p := range Partitions {
		if epoch, ok := l.Epoch(p); ok {
			l.renew(ctx, p, epoch)
		}
	}
	if err := l.Heartbeat(ctx); err != nil {
		slog.Warn("lease heartbeat failed", "err", err)
		return
	}
	peers, err := l.LivePeers(ctx)
	if err != nil {
		slog.Warn("lease peer list failed", "err", err)
		return
	}
	floor, ceil := shares(len(peers))
	l.mu.Lock()
	l.ceil = ceil
	l.mu.Unlock()
	held := l.Held()
	if len(held) > ceil {
		for _, p := range held[ceil:] {
			l.handOff(ctx, p)
		}
		return
	}
	// Holding between floor and ceil is fine, unless a peer is stuck below floor because the
	// rest sit at ceil (8/8 + a newcomer → 6/6/4: nothing free, nobody above ceil). Then cores
	// above floor give one partition each per tick until nobody is short.
	short := l.peerBelow(ctx, peers, floor)
	if len(held) > floor && short {
		l.handOff(ctx, held[len(held)-1])
		return
	}
	if !short {
		// The hand-off cooldown only exists to leave a partition for a peer that is short. With
		// nobody short (the peer took it, or left), it must not stop this core taking it back.
		l.mu.Lock()
		clear(l.handedOff)
		l.mu.Unlock()
	}
	want := floor
	if len(held) >= floor {
		want = min(len(held)+1, ceil)
	}
	for p := 0; p < Partitions && len(held) < want; p++ {
		if _, ok := l.Epoch(p); ok || l.justHandedOff(p) {
			continue
		}
		_, ok, err := l.TryAcquire(ctx, p)
		if err != nil {
			slog.Warn("lease acquire failed", "partition", p, "err", err)
			return
		}
		if ok {
			held = append(held, p)
		}
	}
}

// peerBelow reports whether some live peer holds fewer than floor partitions, reading every
// lease in one MGET. An error counts as "no": shedding is an optimisation, never a necessity.
func (l *Leases) peerBelow(ctx context.Context, peers []Peer, floor int) bool {
	owners, err := l.backend.owners(ctx)
	if err != nil {
		return false
	}
	count := map[string]int{}
	for _, o := range owners {
		count[o.Node]++
	}
	for _, p := range peers {
		if p.Node != l.node && count[p.Node] < floor {
			return true
		}
	}
	return false
}

// Held lists the partitions this core holds, lowest first.
func (l *Leases) Held() []int {
	l.mu.Lock()
	defer l.mu.Unlock()
	ps := make([]int, 0, len(l.held))
	for p := range l.held {
		ps = append(ps, p)
	}
	slices.Sort(ps)
	return ps
}

// handOff gives partition p back to the pool on purpose (rebalancing). Local state goes first,
// so this core stops sequencing p before anyone else can take it; then the lease is deleted,
// only if it is still ours, so a peer can acquire it (with a higher epoch) on its next tick.
func (l *Leases) handOff(ctx context.Context, p int) {
	epoch, ok := l.Epoch(p)
	if !ok || !l.drop(p, epoch) {
		return
	}
	if err := l.backend.release(ctx, p, l.me(epoch)); err != nil {
		slog.Warn("lease hand-off: release failed; the lease expires by TTL instead", "partition", p, "err", err)
		return
	}
	l.mu.Lock()
	l.handedOff[p] = l.wall()
	l.mu.Unlock()
	slog.Info("lease handed off for rebalancing", "partition", p, "epoch", epoch)
}

// handOffCooldown is how long a core leaves a partition it handed off for its peers: two lease
// ticks, so the peer short of its share ticks at least once before this core may take p again.
const handOffCooldown = 2 * RenewEvery

// justHandedOff reports whether this core gave p away within handOffCooldown. Without it a
// hand-off between cores with unequal shares (16 over 3) churned forever: the giver dropped from
// ceil to ceil-1, its own router (or next tick) took the still-free partition straight back
// before the newcomer ticked, and the newcomer stayed short (found in the ZL-M6 review).
func (l *Leases) justHandedOff(p int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	at, ok := l.handedOff[p]
	return ok && time.Since(at) < handOffCooldown
}

// renew extends partition p's lease, or gives p up if renewal fails. A Redis error counts as
// a failure: if we can't prove we still own it, we must behave as if we don't.
func (l *Leases) renew(ctx context.Context, p int, epoch int64) {
	ok, err := l.backend.renew(ctx, p, l.me(epoch))
	if ok {
		return
	}
	if l.drop(p, epoch) {
		slog.Warn("lease lost", "partition", p, "epoch", epoch, "err", err)
	}
}

// drop forgets partition p locally and tells the Sequencer to clear its counters, but only if
// we still hold p under epoch (ZL-M6, audit C4). A caller that read epoch E and then waited
// (a renewal, a fenced request) must not throw away a newer lease E+2 this core took meanwhile:
// that left the router answering "retry" for p until the lease TTL ran out.
func (l *Leases) drop(p int, epoch int64) bool {
	l.mu.Lock()
	cur, ok := l.held[p]
	if ok && cur == epoch {
		delete(l.held, p)
	}
	l.mu.Unlock()
	if !ok || cur != epoch {
		return false
	}
	if l.onLost != nil {
		l.onLost(p)
	}
	return true
}

// TryAcquire takes partition p if it is free. Returns (epoch, true) on success. The Router
// also calls it directly when it finds a partition with no owner, so the first message after
// a failover doesn't wait for the next tick.
func (l *Leases) TryAcquire(ctx context.Context, p int) (int64, bool, error) {
	epoch, ok, err := l.backend.acquire(ctx, p, l.node, l.addr)
	if err != nil || !ok {
		return 0, false, err
	}
	l.mu.Lock()
	l.held[p] = epoch
	l.mu.Unlock()
	slog.Info("lease acquired", "partition", p, "epoch", epoch)
	return epoch, true, nil
}

// TryAcquireWithinShare is TryAcquire for the Router's "nobody owns this partition" path: it
// takes p only while this core is below its fair share (ZL-M6). Without the check, a busy
// partition that Tick had just handed off was grabbed straight back by the next request, before
// the peer it was meant for ever ticked, and it never moved at all. Above the share the request
// gets "retry" and the peer takes p within one tick. A dead peer drops out of the directory after
// LeaseTTL, the share grows, and then this path takes p again: availability is only delayed.
func (l *Leases) TryAcquireWithinShare(ctx context.Context, p int) (int64, bool, error) {
	l.mu.Lock()
	full := len(l.held) >= l.ceil
	l.mu.Unlock()
	if full || l.justHandedOff(p) {
		return 0, false, nil
	}
	return l.TryAcquire(ctx, p)
}

// Fenced is called when Postgres refused a write made with our epoch for partition p. Two
// different situations end up here, and both are handled the same way:
//
//   - A newer owner really exists (we were paused). Its epoch is already >= seen, so the
//     counter doesn't move, and the lease isn't ours, so nothing is deleted. We just stop.
//   - Redis lost its counter (flush, failover without persistence) and handed out an epoch
//     below what Postgres remembers. Raising the counter to seen means the next acquire
//     gets seen+1 and the partition works again instead of being fenced forever.
//
// The source of truth for "which epoch is valid" is Postgres; Redis only hands out numbers.
//
// epoch is the one the fenced write used (ZL-M6, audit C4). Only that lease is dropped, locally
// and in Redis: if this core has meanwhile re-acquired p under a newer epoch, the newer lease is
// valid and stays.
func (l *Leases) Fenced(ctx context.Context, p int, epoch, seen int64) error {
	l.drop(p, epoch)
	return l.backend.fenced(ctx, p, l.me(epoch), seen)
}

// Epoch reports whether this core believes it owns p, and with which epoch. "Believes" is
// the honest word: after a long pause we may be wrong, and that's what fencing is for.
func (l *Leases) Epoch(p int) (int64, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e, ok := l.held[p]
	return e, ok
}

// Owner reads the current owner of p from Redis (used to forward a SEND to another core).
// ok=false means nobody holds the lease right now.
func (l *Leases) Owner(ctx context.Context, p int) (Owner, bool, error) {
	return l.backend.owner(ctx, p)
}

// Release gives back every partition on graceful shutdown, so the other core takes over
// immediately instead of waiting for the TTL. A crash (kill -9) skips this and the TTL does
// the job: that difference is what demo 3 lets you feel.
func (l *Leases) Release(ctx context.Context) {
	l.mu.Lock()
	held := l.held
	l.held = map[int]int64{}
	l.mu.Unlock()
	for p, epoch := range held {
		l.backend.release(ctx, p, l.me(epoch))
	}
	l.leave(ctx)
}
