package delivery_test

import (
	"context"
	"sync"
	"testing"
	"time"

	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

type ctxKey struct{}

// fakes: members of every conversation are alice and bob; bob has one device on cs-1.
type fakeMembers struct{}

func (fakeMembers) Members(context.Context, int64) ([]string, error) {
	return []string{"alice", "bob"}, nil
}

// seenCtx is what the fan-out job saw of its context while it ran: the job's context is cancelled
// when the job returns, so it must be inspected from inside.
type seenCtx struct {
	err error
	tp  string
}

type fakeRecipients struct{ seen chan seenCtx }

func (r fakeRecipients) BumpAndLocate(ctx context.Context, users []string, m chat.Message) ([]appdelivery.Session, error) {
	r.seen <- seenCtx{err: ctx.Err(), tp: fakeTracing{}.From(ctx)}
	return []appdelivery.Session{{User: "bob", Device: "pc", Node: "cs-1"}}, nil
}
func (r fakeRecipients) Locate(context.Context, []string) ([]appdelivery.Session, error) {
	return nil, nil
}

type fakePublisher struct{}

func (fakePublisher) PublishMessage(context.Context, chat.Message, map[string][]appdelivery.Target) error {
	return nil
}
func (fakePublisher) PublishReceipt(context.Context, chat.ReceiptState, map[string][]appdelivery.Target) error {
	return nil
}
func (fakePublisher) PublishEvent(context.Context, reaction.Event, map[string][]appdelivery.Target) error {
	return nil
}

// fakeTracing keeps the traceparent under a context key, as the real one does.
type fakeTracing struct{}

func (fakeTracing) From(ctx context.Context) string { s, _ := ctx.Value(ctxKey{}).(string); return s }
func (fakeTracing) With(ctx context.Context, tp string) context.Context {
	return context.WithValue(ctx, ctxKey{}, tp)
}
func (fakeTracing) ID(tp string) string { return tp }

type recordDone struct {
	mu   sync.Mutex
	rows []int64
}

func (d *recordDone) DoneOutbox(_ context.Context, conv, seq int64) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.rows = append(d.rows, conv*1000+seq)
	return nil
}

type nopMetrics struct{}

func (nopMetrics) FanoutStarted()               {}
func (nopMetrics) FanoutFinished(time.Duration) {}
func (nopMetrics) Spilled()                     {}

// TestScheduleDetachesFromCaller (R5): the CS hangs up once it has its ACK, and that must not
// cancel delivery to everyone else. Cancel the caller's context right after Schedule: the
// fan-out job must see a context that is NOT cancelled and carries the same traceparent, and the
// outbox row is cleared once delivery succeeded.
func TestScheduleDetachesFromCaller(t *testing.T) {
	seen := make(chan seenCtx, 1)
	fan := appdelivery.NewFanout(fakeMembers{}, fakeRecipients{seen: seen}, fakePublisher{})
	done := &recordDone{}
	sched := appdelivery.NewScheduler(fan, done, fakeTracing{}, appdelivery.SchedulerConfig{}, nopMetrics{})

	caller, cancel := context.WithCancel(fakeTracing{}.With(context.Background(), "00-trace-parent-01"))
	sched.Schedule(caller, chat.Message{ConvID: 7, ServerID: 2, EventSeq: 3, Sender: "alice", SenderDevice: "phone"})
	cancel() // the request is over
	sched.Wait()

	select {
	case got := <-seen:
		if got.err != nil {
			t.Fatalf("the fan-out job's context was cancelled with the caller's: %v", got.err)
		}
		if got.tp != "00-trace-parent-01" {
			t.Fatalf("the fan-out job's traceparent = %q, want the request's", got.tp)
		}
	default:
		t.Fatal("the fan-out job never ran")
	}
	if len(done.rows) != 1 || done.rows[0] != 7003 {
		t.Fatalf("outbox rows cleared = %v, want conv 7 event_seq 3 once", done.rows)
	}
}
