// Package snowflake mints server_id: a 53-bit id any core can make without asking anyone, so
// messages need no per-chat sequencer (v2 diagram, "Snowflake server_id → used only for order").
//
//	41 bits ms since Epoch | 4 bits node | 8 bits sequence
//
// 53 bits, not Twitter's 63, so the id is exact as a JS number, an IndexedDB key and a SQLite
// INTEGER read by node:sqlite. That gives ~69 years, 16 core nodes and 256 ids per ms per node.
package snowflake

import (
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// Epoch is ms 0 of every id.
var Epoch = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

const (
	nodeBits = 4
	seqBits  = 8
	maxNode  = 1<<nodeBits - 1
	maxSeq   = 1<<seqBits - 1
	// maxBack is how far back the clock may jump before Next gives up instead of waiting.
	maxBack = 5 * time.Second
)

// ErrClockBack means the clock went back more than 5 s: waiting it out would stall every send.
var ErrClockBack = errors.New("snowflake: clock moved back more than 5s")

// Generator hands out increasing ids for one node. It is safe for concurrent use.
type Generator struct {
	node  int64
	now   func() time.Time
	sleep func(time.Duration)

	mu     sync.Mutex
	lastMs int64
	seq    int64
}

// New returns the generator of node (0-15). now is the clock, time.Now outside tests.
func New(node int, now func() time.Time) (*Generator, error) {
	if node < 0 || node > maxNode {
		return nil, fmt.Errorf("snowflake: node %d not in 0-%d", node, maxNode)
	}
	return &Generator{node: int64(node), now: now, sleep: time.Sleep, lastMs: -1}, nil
}

// Next returns a new id, above every id this generator returned before. When the 256 ids of a
// ms are used up, or the clock went back up to 5 s, it waits for the clock to pass the last ms.
func (g *Generator) Next() (int64, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	ms := g.ms()
	if ms < g.lastMs {
		back := time.Duration(g.lastMs-ms) * time.Millisecond
		if back > maxBack {
			return 0, fmt.Errorf("%w (%s)", ErrClockBack, back)
		}
		slog.Warn("snowflake.clock_back", "back", back)
		for ms < g.lastMs {
			g.sleep(time.Millisecond)
			ms = g.ms()
		}
	}
	if ms == g.lastMs {
		g.seq++
		if g.seq > maxSeq {
			for ms <= g.lastMs {
				g.sleep(100 * time.Microsecond)
				ms = g.ms()
			}
			g.seq = 0
		}
	} else {
		g.seq = 0
	}
	g.lastMs = ms
	return ms<<(nodeBits+seqBits) | g.node<<seqBits | g.seq, nil
}

func (g *Generator) ms() int64 { return g.now().Sub(Epoch).Milliseconds() }

// Parts splits an id into its ms since Epoch, node and sequence.
func Parts(id int64) (ms int64, node, seq int) {
	return id >> (nodeBits + seqBits), int(id >> seqBits & maxNode), int(id & maxSeq)
}

// Time is the wall-clock ms the id was minted at (unix ms), what the wire calls ts.
func Time(id int64) int64 {
	ms, _, _ := Parts(id)
	return Epoch.UnixMilli() + ms
}
