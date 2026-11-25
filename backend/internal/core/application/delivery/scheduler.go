package delivery

import (
	"context"
	"sync"
	"time"
)

// DefaultMaxBackground is the bulkhead for general background jobs: enough for bursts, small
// enough that a slow Redis can't pile up tens of thousands of goroutines.
const DefaultMaxBackground = 256

// DefaultMaxReceipts is the receipt bulkhead. Found by `chat sim`: in a 200-member group one
// message brings back ~320 DELIVERED/READ, and sharing the general pool let them take every pool
// connection. Most jobs are only a Redis publish (senderCache answers the lookup), so the bulkhead
// can be wide; the Postgres side is capped separately by maxSenderLoads.
const DefaultMaxReceipts = 64

// jobBudget is how long one background job may run, on its own context.
const jobBudget = 10 * time.Second

// SchedulerConfig sizes the two pools. 0 (or less) means the Default constants.
type SchedulerConfig struct {
	MaxBackground, MaxReceipts int
}

// Scheduler runs the core's background work after a request has its answer: receipt
// notifications in their own bulkhead, anything else in the general one. Each is a counting
// semaphore, and both share one shutdown wait. It satisfies appchat.ReceiptRunner. (Message
// delivery is the fan-out worker's, not a job here.)
type Scheduler struct {
	slots        chan struct{} // the general bulkhead
	receiptSlots chan struct{} // the receipt bulkhead, apart so receipts never starve other jobs

	mu     sync.Mutex // guards closed and bg.Add against Wait
	closed bool
	bg     sync.WaitGroup
}

// NewScheduler builds the scheduler.
func NewScheduler(cfg SchedulerConfig) *Scheduler {
	if cfg.MaxBackground <= 0 {
		cfg.MaxBackground = DefaultMaxBackground
	}
	if cfg.MaxReceipts <= 0 {
		cfg.MaxReceipts = DefaultMaxReceipts
	}
	return &Scheduler{slots: make(chan struct{}, cfg.MaxBackground), receiptSlots: make(chan struct{}, cfg.MaxReceipts)}
}

// Wait blocks until background jobs finish, so a graceful shutdown doesn't cut a
// receipt halfway (it would be recovered by SYNC anyway, but clean is nicer). After Wait no new
// background job starts: a handler that outlived the HTTP drain timeout can no longer call
// bg.Add while bg.Wait runs, which sync.WaitGroup forbids (ZL-M6, audit shutdown (b)).
func (s *Scheduler) Wait() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.bg.Wait()
}

// Background runs job on a context detached from the request (10s budget), inside the
// bulkhead (ZL-M6, audit P5). It returns false, without running job, when every slot is taken
// or the core is shutting down; the caller then falls back to its durable path. Before the
// bulkhead each ACK started a goroutine unconditionally, so a slow Redis turned 10,000 sends
// into 10,000 goroutines waiting on it.
func (s *Scheduler) Background(job func(ctx context.Context)) bool {
	return s.runIn(s.slots, job)
}

// ReceiptJob is Background for receipt notifications, in the receipt bulkhead.
func (s *Scheduler) ReceiptJob(job func(ctx context.Context)) bool {
	return s.runIn(s.receiptSlots, job)
}

// Run implements appchat.ReceiptRunner: a receipt job in the receipt bulkhead.
func (s *Scheduler) Run(job func(ctx context.Context)) bool { return s.ReceiptJob(job) }

// runIn starts job if slots has room; both bulkheads share the shutdown wait.
func (s *Scheduler) runIn(slots chan struct{}, job func(ctx context.Context)) bool {
	select {
	case slots <- struct{}{}:
	default:
		return false
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		<-slots
		return false
	}
	s.bg.Add(1)
	s.mu.Unlock()
	go func() {
		defer s.bg.Done()
		defer func() { <-slots }()
		ctx, cancel := context.WithTimeout(context.Background(), jobBudget)
		defer cancel()
		job(ctx)
	}()
	return true
}

// Running is how many background jobs hold a slot right now.
func (s *Scheduler) Running() int { return len(s.slots) + len(s.receiptSlots) }
