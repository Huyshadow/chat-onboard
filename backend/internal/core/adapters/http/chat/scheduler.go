package chat

import (
	"context"
	"log/slog"
	"time"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/platform/observability/trace"
)

// scheduler implements appchat.DeliveryScheduler over the fan-out bulkhead.
type scheduler struct {
	b       *Bulkheads
	deliver func(ctx context.Context, m chat.Message) error
	done    func(ctx context.Context, conv, seq int64) error
	skip    bool
}

// Scheduler returns the DeliveryScheduler of the SEND use case: deliver is the fast-path fan-out,
// done clears the message's outbox row after a successful delivery, and skipFanout is the chaos
// switch (chat core --chaos-skip-fanout): commit and ACK as usual, but never run the fast-path
// fan-out, exactly like a core that crashed right after its ACK. Only the outbox sweeper can
// deliver those messages. Never set in normal runs.
func (b *Bulkheads) Scheduler(deliver func(ctx context.Context, m chat.Message) error,
	done func(ctx context.Context, conv, seq int64) error, skipFanout bool) appchat.DeliveryScheduler {
	return scheduler{b: b, deliver: deliver, done: done, skip: skipFanout}
}

// Schedule runs delivery after the ACK, on a context detached from the request: the CS
// may hang up once it has its ACK, and that must not cancel delivery to everyone else.
// This is the artifact's "hot path" (Sequencer → Fan-out directly). On success it deletes the
// message's outbox row; on failure it leaves the row for the sweeper (internal/relay), which
// is the durable path.
func (s scheduler) Schedule(ctx context.Context, msg chat.Message) {
	tp := trace.From(ctx)
	slog.Debug("appended", "trace", trace.ID(tp), "conv", msg.ConvID, "seq", msg.Seq)
	if s.skip {
		slog.Warn("chaos: skipping fast-path fan-out; the outbox sweeper must deliver", "conv", msg.ConvID, "seq", msg.Seq)
		return
	}
	started := s.b.Background(func(ctx context.Context) {
		ctx = trace.With(ctx, tp) // the detached context keeps the request's trace (ZL-M7 A19)
		metrics.FanoutInflight.Add(1)
		start := time.Now()
		err := s.deliver(ctx, msg)
		metrics.ObserveFanout(time.Since(start))
		metrics.FanoutInflight.Add(-1)
		if err != nil {
			slog.Warn("fanout incomplete; the outbox sweeper will retry", "conv", msg.ConvID, "seq", msg.Seq, "err", err)
			return
		}
		if err := s.done(ctx, msg.ConvID, msg.Seq); err != nil {
			slog.Warn("could not clear outbox row; the sweeper will deliver it again (harmless)", "err", err)
		}
	})
	if !started {
		// Spill to the durable path: the outbox row committed with the message is still there,
		// and the sweeper delivers it within ~0.5–0.6s by poll. Nothing is lost; the
		// bulkhead only trades a little latency for bounded memory.
		metrics.FanoutSpilled.Add(1)
		slog.Warn("fan-out bulkhead full; leaving this message to the outbox sweeper", "conv", msg.ConvID, "seq", msg.Seq)
	}
}
