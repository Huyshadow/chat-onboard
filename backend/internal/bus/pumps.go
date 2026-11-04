package bus

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/huydang/backend/internal/sequencer"
)

// Ownership answers "do I own partition p, and under which lease epoch?".
// *sequencer.Leases implements it.
type Ownership interface {
	Epoch(p int) (int64, bool)
}

// NewProducer makes the producer for partition p.
type NewProducer func(p int) (Producer, error)

// ManageEvery is how often the manager compares running pumps with owned partitions (D8).
const ManageEvery = 500 * time.Millisecond

// fencedRetryAfter is how long a fenced partition stays idle under the same epoch. By then a
// stale owner has seen its lease lost (it fails its next renew within LeaseTTL+RenewEvery), so
// two cores can't fence each other back and forth for long, and a healthy owner that was
// fenced by a zombie's late first transaction still recovers.
const fencedRetryAfter = sequencer.LeaseTTL + sequencer.RenewEvery

// fence remembers when, and under which lease epoch, a partition's producer was fenced.
type fence struct {
	epoch int64
	at    time.Time
}

// Pumps runs one pump per partition this core holds the sequencer lease for, and nothing else.
// It reuses ZL-M1's leases instead of adding new coordination (D8).
type Pumps struct {
	own          Ownership
	out          Outbox
	newProducer  NewProducer
	AfterPublish func() error // copied into every pump (demo chaos flag)

	mu       sync.Mutex
	running  map[int]*runningPump
	fencedAt map[int]fence

	FencedRetryAfter time.Duration // how long a fence blocks a restart under the same epoch
}

// runningPump is one live pump and how to stop it.
type runningPump struct {
	epoch  int64
	pump   *Pump
	cancel context.CancelFunc
	done   chan struct{}
}

// NewPumps builds the manager.
func NewPumps(own Ownership, out Outbox, newProducer NewProducer) *Pumps {
	return &Pumps{own: own, out: out, newProducer: newProducer,
		running: map[int]*runningPump{}, fencedAt: map[int]fence{}, FencedRetryAfter: fencedRetryAfter}
}

// Run ticks every ManageEvery until ctx ends, then stops every pump and waits for them.
func (m *Pumps) Run(ctx context.Context) {
	defer m.stopAll()
	t := time.NewTicker(ManageEvery)
	defer t.Stop()
	for {
		m.Tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Tick makes the running pumps match the owned partitions. A pump is replaced when its
// partition is lost, its epoch changed, or it stopped by itself. A partition whose producer
// was fenced waits for a NEW epoch, or for FencedRetryAfter, before it gets a pump again.
// Call it from one goroutine only (Run): concurrent Ticks could start two pumps for one partition.
func (m *Pumps) Tick(ctx context.Context) {
	for p := range Partitions {
		epoch, mine := m.own.Epoch(p)
		if r := m.get(p); r != nil && (!mine || r.epoch != epoch || m.finished(p)) {
			m.stop(p)
		}
		if mine && m.get(p) == nil && !m.wasFenced(p, epoch) {
			m.start(ctx, p, epoch)
		}
	}
}

// Wake tells partition p's pump that a row was just committed. No pump here: nothing to do
// (the owner's pump will see the row on its next poll).
func (m *Pumps) Wake(p int) {
	if r := m.get(p); r != nil {
		r.pump.Wake()
	}
}

// Running lists partitions with a live pump, sorted (for tests and logs).
func (m *Pumps) Running() []int {
	m.mu.Lock()
	defer m.mu.Unlock()
	var ps []int
	for p := range m.running {
		ps = append(ps, p)
	}
	slices.Sort(ps)
	return ps
}

// start creates partition p's producer and pump and runs the pump in its own goroutine.
func (m *Pumps) start(ctx context.Context, p int, epoch int64) {
	prod, err := m.newProducer(p)
	if err != nil {
		slog.Warn("pump: cannot create producer, retrying next tick", "partition", p, "err", err)
		return
	}
	pump := NewPump(p, m.out, prod)
	pump.AfterPublish = m.AfterPublish
	pctx, cancel := context.WithCancel(ctx)
	r := &runningPump{epoch: epoch, pump: pump, cancel: cancel, done: make(chan struct{})}
	m.mu.Lock()
	m.running[p] = r
	m.mu.Unlock()
	go m.runPump(pctx, r, prod)
}

// runPump runs one pump until it stops, then closes its producer. A fenced stop is remembered
// so Tick doesn't restart it under the same epoch.
func (m *Pumps) runPump(ctx context.Context, r *runningPump, prod Producer) {
	defer close(r.done)
	defer prod.Close()
	if err := r.pump.Run(ctx); IsFenced(err) {
		slog.Warn("pump: ProducerFenced, a newer owner of this partition took over", "partition", r.pump.P, "epoch", r.epoch)
		m.mu.Lock()
		m.fencedAt[r.pump.P] = fence{epoch: r.epoch, at: time.Now()}
		m.mu.Unlock()
	}
}

// stop cancels partition p's pump and waits until it has exited.
func (m *Pumps) stop(p int) {
	m.mu.Lock()
	r := m.running[p]
	delete(m.running, p)
	m.mu.Unlock()
	if r == nil {
		return
	}
	r.cancel()
	<-r.done
}

// stopAll stops every pump (shutdown).
func (m *Pumps) stopAll() {
	for _, p := range m.Running() {
		m.stop(p)
	}
}

// get returns partition p's pump, or nil.
func (m *Pumps) get(p int) *runningPump {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.running[p]
}

// finished reports whether partition p's pump already returned on its own.
func (m *Pumps) finished(p int) bool {
	r := m.get(p)
	if r == nil {
		return false
	}
	select {
	case <-r.done:
		return true
	default:
		return false
	}
}

// wasFenced reports whether p's producer was fenced under this same epoch, recently enough
// that a restart would only fence the other core back.
func (m *Pumps) wasFenced(p int, epoch int64) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.fencedAt[p]
	return ok && e.epoch == epoch && time.Since(e.at) < m.FencedRetryAfter
}
