package fanout

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/huydang/backend/internal/domain/queue"
)

// Config tunes the worker. Zero values take the defaults.
type Config struct {
	Poll         time.Duration // how often to look for tasks other cores wrote (default 100ms)
	Batch        int           // tasks per drain transaction (default 500)
	SyncNeededAt int           // entries for one device in one drain that become SYNC_NEEDED (default 20)
}

func (c Config) withDefaults() Config {
	if c.Poll <= 0 {
		c.Poll = 100 * time.Millisecond
	}
	if c.Batch <= 0 {
		c.Batch = 500
	}
	if c.SyncNeededAt <= 0 {
		c.SyncNeededAt = 20
	}
	return c
}

// Worker drains fan-out partitions on this core. Every core runs one; the partition row lock
// decides which core appends a partition's tasks at a time, so no coordination is needed.
type Worker struct {
	d   Drainer
	p   Pusher
	cfg Config

	mu    sync.Mutex
	woken map[int]bool
	kick  chan struct{}
}

// New builds a worker over d and p.
func New(d Drainer, p Pusher, cfg Config) *Worker {
	return &Worker{d: d, p: p, cfg: cfg.withDefaults(), woken: map[int]bool{}, kick: make(chan struct{}, 1)}
}

// Wake is the fast path: this core just committed tasks for parts. It never blocks the sender.
func (w *Worker) Wake(parts []int) {
	w.mu.Lock()
	for _, p := range parts {
		w.woken[p] = true
	}
	w.mu.Unlock()
	select {
	case w.kick <- struct{}{}:
	default:
	}
}

// Run drains woken partitions at once and polls for the rest until ctx ends. Partitions are
// drained one after the other; a partition is drained again while its pages come back full.
func (w *Worker) Run(ctx context.Context) {
	tick := time.NewTicker(w.cfg.Poll)
	defer tick.Stop()
	for {
		var parts []int
		select {
		case <-ctx.Done():
			return
		case <-w.kick:
			parts = w.takeWoken()
		case <-tick.C:
			pending, err := w.d.Pending(ctx)
			if err != nil {
				if ctx.Err() == nil {
					slog.Warn("fanout.pending", "err", err)
				}
				continue
			}
			parts = append(w.takeWoken(), pending...)
			slices.Sort(parts)
			parts = slices.Compact(parts)
		}
		for _, p := range parts {
			w.drain(ctx, p)
		}
	}
}

func (w *Worker) takeWoken() []int {
	w.mu.Lock()
	defer w.mu.Unlock()
	parts := make([]int, 0, len(w.woken))
	for p := range w.woken {
		parts = append(parts, p)
	}
	clear(w.woken)
	slices.Sort(parts)
	return parts
}

// drain empties one partition page by page. Nothing is published before its page committed.
func (w *Worker) drain(ctx context.Context, part int) {
	for ctx.Err() == nil {
		out, locked, err := w.d.Drain(ctx, part, w.cfg.Batch)
		if err != nil {
			slog.Warn("fanout.drain", "part", part, "err", err)
			return
		}
		if !locked || len(out) == 0 {
			return // another core has it, or nothing left
		}
		w.publish(ctx, out)
		n := 0
		for _, a := range out {
			n += len(a.Entries)
		}
		if n < w.cfg.Batch {
			return
		}
	}
}

// publish pushes a committed page: devices far behind get SYNC_NEEDED instead of the entries.
func (w *Worker) publish(ctx context.Context, out []Appended) {
	var push []Appended
	var behind []queue.Device
	for _, a := range out {
		if len(a.Entries) >= w.cfg.SyncNeededAt {
			behind = append(behind, a.Device)
		} else {
			push = append(push, a)
		}
	}
	if err := w.p.Heads(ctx, out); err != nil {
		slog.Warn("fanout.heads", "err", err)
	}
	if len(push) > 0 {
		if err := w.p.Push(ctx, push); err != nil {
			slog.Warn("fanout.push", "err", err)
		}
	}
	if len(behind) > 0 {
		if err := w.p.SyncNeeded(ctx, behind); err != nil {
			slog.Warn("fanout.sync_needed", "err", err)
		}
	}
}
