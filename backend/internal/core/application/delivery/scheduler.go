package delivery

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/huydang/backend/internal/domain/chat"
)

// DefaultMaxFanouts is the bulkhead size: enough for bursts, small enough that a slow Redis
// can't pile up tens of thousands of goroutines each holding a message for 10s.
const DefaultMaxFanouts = 256

// DefaultMaxReceipts is the receipt bulkhead. Found by `chat sim`: in a 200-member group one
// message brings back ~320 DELIVERED/READ, and sharing fan-out's 256 slots let them take every
// pool connection. Most jobs are now only a Redis publish (senderCache answers the lookup), so
// the bulkhead can be wide; the Postgres side is capped separately by maxSenderLoads.
const DefaultMaxReceipts = 64

// jobBudget is how long one background job may run, on its own context.
const jobBudget = 10 * time.Second

// SchedulerConfig sizes the two pools. 0 (or less) means the Default constants.
type SchedulerConfig struct {
	MaxFanouts, MaxReceipts int

	// Skip is the chaos switch (chat core --chaos-skip-fanout): commit and ACK as usual, but never
	// run the fast-path fan-out, exactly like a core that crashed right after its ACK. Only the
	// outbox sweeper can deliver those messages. Never set in normal runs.
	Skip bool
}

// Scheduler runs the core's background work after the ACK. It holds the two worker pools of the
// core: fan-outs after an ACK, and receipt notifications. Each is a counting semaphore, and both
// share one shutdown wait. It satisfies appchat.DeliveryScheduler and appchat.ReceiptRunner.
type Scheduler struct {
	fan  *Fanout
	done OutboxCompletion
	tr   Tracing
	m    SchedulerMetrics
	skip bool

	slots        chan struct{} // the fan-out bulkhead: one token per running background fan-out
	receiptSlots chan struct{} // the receipt bulkhead, apart so receipts never starve messages

	mu     sync.Mutex // guards closed and bg.Add against Wait
	closed bool
	bg     sync.WaitGroup
}

// NewScheduler builds the scheduler of fan-out f. done clears a message's outbox row after a
// successful delivery.
func NewScheduler(f *Fanout, done OutboxCompletion, tr Tracing, cfg SchedulerConfig, m SchedulerMetrics) *Scheduler {
	if cfg.MaxFanouts <= 0 {
		cfg.MaxFanouts = DefaultMaxFanouts
	}
	if cfg.MaxReceipts <= 0 {
		cfg.MaxReceipts = DefaultMaxReceipts
	}
	return &Scheduler{fan: f, done: done, tr: tr, m: m, skip: cfg.Skip,
		slots: make(chan struct{}, cfg.MaxFanouts), receiptSlots: make(chan struct{}, cfg.MaxReceipts)}
}

// Schedule runs delivery after the ACK, on a context detached from the request: the CS
// may hang up once it has its ACK, and that must not cancel delivery to everyone else.
// This is the artifact's "hot path" (Sequencer → Fan-out directly). On success it deletes each
// message's outbox row; on failure it leaves the row for the sweeper, which is the durable path.
//
// The messages of one call (one SEND_BATCH, v1/2) are delivered by ONE job, one after another in
// the given order, so their pushes leave in pts order. The first failure stops the job: that
// message and the ones after it keep their outbox rows and the sweeper delivers them, because
// pushing a later one first would give every receiver a pts gap.
func (s *Scheduler) Schedule(ctx context.Context, ms ...chat.Message) {
	if len(ms) == 0 {
		return
	}
	first, last := ms[0], ms[len(ms)-1]
	tp := s.tr.From(ctx)
	slog.Debug("appended", "trace", s.tr.ID(tp), "conv", first.ConvID, "server_id", first.ServerID, "count", len(ms))
	if s.skip {
		slog.Warn("chaos: skipping fast-path fan-out; the outbox sweeper must deliver", "conv", first.ConvID, "server_id", last.ServerID)
		return
	}
	started := s.Background(func(ctx context.Context) {
		ctx = s.tr.With(ctx, tp) // the detached context keeps the request's trace (ZL-M7 A19)
		for _, msg := range ms {
			s.m.FanoutStarted()
			start := time.Now()
			err := s.fan.Deliver(ctx, msg)
			s.m.FanoutFinished(time.Since(start))
			if err != nil {
				slog.Warn("fanout incomplete; the outbox sweeper will retry", "conv", msg.ConvID, "server_id", msg.ServerID, "err", err)
				return
			}
			if err := s.done.DoneOutbox(ctx, msg.ConvID, msg.ServerID, chat.UpdateKindOf(msg.Kind), 0); err != nil {
				slog.Warn("could not clear outbox row; the sweeper will deliver it again (harmless)", "err", err)
			}
		}
	})
	if !started {
		// Spill to the durable path: the outbox rows committed with the messages are still there,
		// and the sweeper delivers them within ~0.5–0.6s by poll. Nothing is lost; the
		// bulkhead only trades a little latency for bounded memory.
		s.m.Spilled()
		slog.Warn("fan-out bulkhead full; leaving these messages to the outbox sweeper", "conv", first.ConvID, "server_id", first.ServerID, "count", len(ms))
	}
}

// ScheduleReact runs the fan-out of react updates (v1/4) in the same bulkhead as messages and
// clears each one's outbox row (conv, server_id, "react", rev) when it succeeds. One call is one
// REACT batch, delivered by ONE job in the given order, so a member's pushes leave in pts order;
// the first failure stops the job and the rest wait for the sweeper (as Schedule does). Spilled or
// failed, the rows stay for the sweeper.
func (s *Scheduler) ScheduleReact(ctx context.Context, rs ...chat.ReactPush) {
	if s.skip || len(rs) == 0 {
		return
	}
	tp := s.tr.From(ctx)
	if !s.Background(func(ctx context.Context) {
		ctx = s.tr.With(ctx, tp)
		for _, r := range rs {
			if err := s.fan.DeliverReact(ctx, r); err != nil {
				slog.Warn("react fan-out incomplete; the outbox sweeper will retry", "conv", r.ConvID, "server_id", r.React.ServerID, "rev", r.React.Rev, "err", err)
				return
			}
			if err := s.done.DoneOutbox(ctx, r.ConvID, r.React.ServerID, chat.UpdateReact, r.React.Rev); err != nil {
				slog.Warn("could not clear outbox row; the sweeper will deliver it again (harmless)", "err", err)
			}
		}
	}) {
		s.m.Spilled()
	}
}

// Wait blocks until background fan-outs finish, so a graceful shutdown doesn't cut a
// delivery halfway (it would be recovered by SYNC anyway, but clean is nicer). After Wait no new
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

// FanoutsRunning is how many background fan-outs hold a slot right now.
func (s *Scheduler) FanoutsRunning() int { return len(s.slots) }

// ReceiptsRunning is how many receipt jobs hold a slot of the receipt bulkhead right now.
func (s *Scheduler) ReceiptsRunning() int { return len(s.receiptSlots) }
