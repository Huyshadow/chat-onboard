package fanout_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/domain/queue"
)

// fakeStore plays Drainer: pages[part] are the answers Drain gives for that partition, in order.
type fakeStore struct {
	mu      sync.Mutex
	pages   map[int][][]fanout.Appended
	err     error
	drained []int
	pending []int
}

func (f *fakeStore) Drain(_ context.Context, part, _ int) ([]fanout.Appended, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.drained = append(f.drained, part)
	if f.err != nil {
		return nil, true, f.err
	}
	if len(f.pages[part]) == 0 {
		return nil, true, nil
	}
	page := f.pages[part][0]
	f.pages[part] = f.pages[part][1:]
	return page, true, nil
}

func (f *fakeStore) Pending(context.Context) ([]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := f.pending
	f.pending = nil
	return p, nil
}

func (f *fakeStore) drainedParts() []int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]int(nil), f.drained...)
}

type fakePusher struct {
	mu         sync.Mutex
	pushed     []fanout.Appended
	syncNeeded []queue.Device
	heads      []fanout.Appended
}

func (p *fakePusher) Push(_ context.Context, a []fanout.Appended) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pushed = append(p.pushed, a...)
	return nil
}
func (p *fakePusher) SyncNeeded(_ context.Context, d []queue.Device) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.syncNeeded = append(p.syncNeeded, d...)
	return nil
}
func (p *fakePusher) Heads(_ context.Context, a []fanout.Appended) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.heads = append(p.heads, a...)
	return nil
}
func (p *fakePusher) snapshot() (pushed, heads int, sync []queue.Device) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.pushed), len(p.heads), append([]queue.Device(nil), p.syncNeeded...)
}

func entries(n int) []queue.Entry {
	out := make([]queue.Entry, n)
	for i := range out {
		out[i] = queue.Entry{ActionID: int64(i + 1), Kind: queue.KindMsg}
	}
	return out
}

var bob, carol = queue.Device{User: "bob", Device: "pc"}, queue.Device{User: "carol", Device: "pc"}

func run(t *testing.T, st *fakeStore, p *fakePusher, cfg fanout.Config) *fanout.Worker {
	t.Helper()
	w := fanout.New(st, p, cfg)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); w.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	return w
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestWakeRunsPartition: a wake drains that partition at once, long before the next poll.
func TestWakeRunsPartition(t *testing.T) {
	st := &fakeStore{pages: map[int][][]fanout.Appended{5: {{{Device: bob, Entries: entries(1)}}}}}
	p := &fakePusher{}
	w := run(t, st, p, fanout.Config{Poll: time.Hour, Batch: 100, SyncNeededAt: 20})
	w.Wake([]int{5})
	eventually(t, "partition 5 pushed", func() bool { n, _, _ := p.snapshot(); return n == 1 })
}

// TestPollFindsPendingPartitions: tasks written by another core (no wake here) are found by the poll.
func TestPollFindsPendingPartitions(t *testing.T) {
	st := &fakeStore{pending: []int{7}, pages: map[int][][]fanout.Appended{7: {{{Device: bob, Entries: entries(1)}}}}}
	p := &fakePusher{}
	run(t, st, p, fanout.Config{Poll: 10 * time.Millisecond, Batch: 100, SyncNeededAt: 20})
	eventually(t, "partition 7 pushed by the poll", func() bool { n, _, _ := p.snapshot(); return n == 1 })
}

// TestWorkerPushesAfterCommitOnly: a drain that failed (rolled back) pushes nothing.
func TestWorkerPushesAfterCommitOnly(t *testing.T) {
	st := &fakeStore{err: errors.New("deadlock detected")}
	p := &fakePusher{}
	w := run(t, st, p, fanout.Config{Poll: time.Hour, Batch: 100, SyncNeededAt: 20})
	w.Wake([]int{1})
	eventually(t, "the drain attempt", func() bool { return len(st.drainedParts()) > 0 })
	time.Sleep(20 * time.Millisecond)
	if n, h, s := p.snapshot(); n+h+len(s) != 0 {
		t.Fatalf("pushed %d, heads %d, sync %d after a failed drain, want nothing", n, h, len(s))
	}
}

// TestWorkerSyncNeeded: a device that got 20 or more entries in one drain is told SYNC_NEEDED
// (it PULLs) instead of 20 PUSH frames; the others get their pushes. Every head is published.
func TestWorkerSyncNeeded(t *testing.T) {
	st := &fakeStore{pages: map[int][][]fanout.Appended{2: {{{Device: bob, Entries: entries(25)}, {Device: carol, Entries: entries(1)}}}}}
	p := &fakePusher{}
	w := run(t, st, p, fanout.Config{Poll: time.Hour, Batch: 100, SyncNeededAt: 20})
	w.Wake([]int{2})
	eventually(t, "the drain to be published", func() bool { _, h, _ := p.snapshot(); return h == 2 })
	n, _, sync := p.snapshot()
	if n != 1 || len(sync) != 1 || sync[0] != bob {
		t.Fatalf("pushed %d, sync needed %v; want carol pushed and bob told SYNC_NEEDED", n, sync)
	}
}

// TestWorkerDrainsUntilShortPage: a full page means more may wait, so the partition is drained
// again at once, until a page comes back short.
func TestWorkerDrainsUntilShortPage(t *testing.T) {
	st := &fakeStore{pages: map[int][][]fanout.Appended{4: {
		{{Device: bob, Entries: entries(2)}},
		{{Device: bob, Entries: entries(1)}},
	}}}
	p := &fakePusher{}
	w := run(t, st, p, fanout.Config{Poll: time.Hour, Batch: 2, SyncNeededAt: 20})
	w.Wake([]int{4})
	eventually(t, "both pages pushed", func() bool { n, _, _ := p.snapshot(); return n == 2 })
}
