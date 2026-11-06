package chat

import (
	"context"
	"sync"
	"time"
)

// DefaultMaxFanouts is the bulkhead size: enough for bursts, small enough that a slow Redis
// can't pile up tens of thousands of goroutines each holding a message for 10s.
const DefaultMaxFanouts = 256

// DefaultMaxReceipts is the receipt bulkhead. Found by `chat sim`: in a 200-member group one
// message brings back ~320 DELIVERED/READ, and sharing fan-out's 256 slots let them take every
// pool connection. Most jobs are now only a Redis publish (senderCache answers the lookup), so
// the bulkhead can be wide; the Postgres side is capped separately by maxSenderLoads.
const DefaultMaxReceipts = 64

// Bulkheads are the two worker pools of the core's background work: fan-outs after an ACK, and
// receipt notifications. Each is a counting semaphore, and both share one shutdown wait.
type Bulkheads struct {
	slots        chan struct{} // the fan-out bulkhead: one token per running background fan-out
	receiptSlots chan struct{} // the receipt bulkhead, apart so receipts never starve messages

	mu     sync.Mutex // guards closed and bg.Add against Wait
	closed bool
	bg     sync.WaitGroup
}

// NewBulkheads builds the pools. 0 (or less) means DefaultMaxFanouts and DefaultMaxReceipts.
func NewBulkheads(maxFanouts, maxReceipts int) *Bulkheads {
	if maxFanouts <= 0 {
		maxFanouts = DefaultMaxFanouts
	}
	if maxReceipts <= 0 {
		maxReceipts = DefaultMaxReceipts
	}
	return &Bulkheads{slots: make(chan struct{}, maxFanouts), receiptSlots: make(chan struct{}, maxReceipts)}
}

// Wait blocks until background fan-outs finish, so a graceful shutdown doesn't cut a
// delivery halfway (it would be recovered by SYNC anyway, but clean is nicer). After Wait no new
// background job starts: a handler that outlived the HTTP drain timeout can no longer call
// bg.Add while bg.Wait runs, which sync.WaitGroup forbids (ZL-M6, audit shutdown (b)).
func (b *Bulkheads) Wait() {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
	b.bg.Wait()
}

// Background runs job on a context detached from the request (10s budget), inside the
// bulkhead (ZL-M6, audit P5). It returns false, without running job, when every slot is taken
// or the core is shutting down; the caller then falls back to its durable path. Before the
// bulkhead each ACK started a goroutine unconditionally, so a slow Redis turned 10,000 sends
// into 10,000 goroutines waiting on it.
func (b *Bulkheads) Background(job func(ctx context.Context)) bool {
	return b.runIn(b.slots, job)
}

// ReceiptJob is Background for receipt notifications, in the receipt bulkhead.
func (b *Bulkheads) ReceiptJob(job func(ctx context.Context)) bool {
	return b.runIn(b.receiptSlots, job)
}

// runIn starts job if slots has room; both bulkheads share the shutdown wait.
func (b *Bulkheads) runIn(slots chan struct{}, job func(ctx context.Context)) bool {
	select {
	case slots <- struct{}{}:
	default:
		return false
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		<-slots
		return false
	}
	b.bg.Add(1)
	b.mu.Unlock()
	go func() {
		defer b.bg.Done()
		defer func() { <-slots }()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		job(ctx)
	}()
	return true
}

// Run implements appchat.ReceiptRunner: a receipt job in the receipt bulkhead.
func (b *Bulkheads) Run(job func(ctx context.Context)) bool { return b.ReceiptJob(job) }

// FanoutsRunning is how many background fan-outs hold a slot right now.
func (b *Bulkheads) FanoutsRunning() int { return len(b.slots) }
