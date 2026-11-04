// Package ring is consistent hashing with virtual nodes (ZL-M7 A11, handbook ch09). Keys and
// nodes are hashed onto one circle of uint64; a key belongs to the first node point clockwise
// from it. Adding or removing a node only moves the keys on the arcs it gains or loses, about
// 1/N of them, where hash % N moves almost all of them.
//
// Each node is placed at `vnodes` points, not one: with one point per node the arcs have random
// lengths and one node can own twice its share; many points average that out.
//
// Where the repo uses it: zcli picks its home CS with it (Order), so a user lands on the same CS
// every time and adding a CS moves ~1/N of the users. Where it deliberately does NOT: the 16
// sequencer partitions stay conv_id % 16, because that count never changes and the Kafka
// partition mapping depends on it (README known limits).
package ring

import (
	"crypto/sha256"
	"encoding/binary"
	"slices"
	"strconv"
)

// Ring is an immutable placement of nodes on the circle. Build a new one when membership changes.
type Ring struct {
	points []uint64          // sorted hash positions
	owner  map[uint64]string // position → node
	nodes  int
}

// New places each node at vnodes positions.
func New(vnodes int, nodes ...string) *Ring {
	r := &Ring{owner: map[uint64]string{}, nodes: len(nodes)}
	for _, n := range nodes {
		for i := range max(vnodes, 1) {
			p := hash(n + "#" + strconv.Itoa(i))
			if _, taken := r.owner[p]; !taken {
				r.owner[p] = n
				r.points = append(r.points, p)
			}
		}
	}
	slices.Sort(r.points)
	return r
}

// hash is the first 8 bytes of sha256: well spread, and the same on every machine and Go
// version (unlike maphash), so every client computes the same placement.
func hash(s string) uint64 {
	h := sha256.Sum256([]byte(s))
	return binary.BigEndian.Uint64(h[:8])
}

// index is the first point at or after key's position, wrapping around the circle.
func (r *Ring) index(key string) int {
	i, _ := slices.BinarySearch(r.points, hash(key))
	if i == len(r.points) {
		i = 0
	}
	return i
}

// Get returns the node that owns key, or "" for an empty ring.
func (r *Ring) Get(key string) string {
	if len(r.points) == 0 {
		return ""
	}
	return r.owner[r.points[r.index(key)]]
}

// Order returns every node once, starting with key's owner and continuing clockwise: the order a
// client tries nodes in when its home is down. Walking the ring (not a fixed list) spreads the
// users of a dead node over all the others instead of piling them onto its neighbour in the list.
func (r *Ring) Order(key string) []string {
	out := make([]string, 0, r.nodes)
	seen := map[string]bool{}
	if len(r.points) == 0 {
		return out
	}
	for i, start := 0, r.index(key); i < len(r.points) && len(out) < r.nodes; i++ {
		n := r.owner[r.points[(start+i)%len(r.points)]]
		if !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	return out
}
