package delivery_test

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	appdelivery "github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/domain/chat"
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
func (fakePublisher) PublishUpdate(context.Context, map[string][]appdelivery.Target) error {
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
	mu    sync.Mutex
	rows  []int64  // conv*1000 + server_id
	kinds []string // the kind of each row, as DoneOutbox got it ("message", "recall", "react")
	revs  []int64
}

func (d *recordDone) DoneOutbox(_ context.Context, conv, serverID int64, kind string, rev int64) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.rows = append(d.rows, conv*1000+serverID)
	d.kinds, d.revs = append(d.kinds, kind), append(d.revs, rev)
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
	sched.Schedule(caller, chat.Message{ConvID: 7, ServerID: 2, Sender: "alice", SenderDevice: "phone"})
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
	if len(done.rows) != 1 || done.rows[0] != 7002 || done.kinds[0] != "message" || done.revs[0] != 0 {
		t.Fatalf("outbox rows cleared = %v %v %v, want (conv 7, server_id 2, message, rev 0) once", done.rows, done.kinds, done.revs)
	}
}

// orderRecipients records the server_ids it is asked to deliver, in order, and fails one.
type orderRecipients struct {
	mu     sync.Mutex
	got    []int64
	failAt int64
}

func (r *orderRecipients) BumpAndLocate(_ context.Context, _ []string, m chat.Message) ([]appdelivery.Session, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.got = append(r.got, m.ServerID)
	if m.ServerID == r.failAt {
		return nil, context.DeadlineExceeded
	}
	return []appdelivery.Session{{User: "bob", Device: "pc", Node: "cs-1"}}, nil
}
func (r *orderRecipients) Locate(context.Context, []string) ([]appdelivery.Session, error) {
	return nil, nil
}

// TestScheduleBatchInOrder (v1/2): the messages of one SEND_BATCH are delivered by ONE job, in the
// batch's order, so their pushes leave in pts order. A failed one stops the job: it and the ones
// after it stay in the outbox for the sweeper (delivering later ones first would open a pts gap).
func TestScheduleBatchInOrder(t *testing.T) {
	rc := &orderRecipients{failAt: 3}
	done := &recordDone{}
	sched := appdelivery.NewScheduler(appdelivery.NewFanout(fakeMembers{}, rc, fakePublisher{}), done, fakeTracing{},
		appdelivery.SchedulerConfig{MaxFanouts: 1}, nopMetrics{})
	var ms []chat.Message
	for sid := int64(1); sid <= 4; sid++ {
		ms = append(ms, chat.Message{ConvID: 7, ServerID: sid, Sender: "alice", SenderDevice: "phone"})
	}
	sched.Schedule(context.Background(), ms...)
	sched.Wait()
	if want := []int64{1, 2, 3}; !slices.Equal(rc.got, want) {
		t.Fatalf("delivered %v, want %v (in order, stopping at the failed one)", rc.got, want)
	}
	if want := []int64{7001, 7002}; !slices.Equal(done.rows, want) {
		t.Fatalf("outbox rows cleared = %v, want %v", done.rows, want)
	}
}

// TestScheduleReactInOrderAndClearsRows (v1/4): the updates of one REACT batch go out in ONE job in
// the batch's order and each clears its outbox row (conv, server_id, "react", rev).
func TestScheduleReactInOrderAndClearsRows(t *testing.T) {
	rc := &orderRecipients{}
	done := &recordDone{}
	sched := appdelivery.NewScheduler(appdelivery.NewFanout(fakeMembers{}, rc, fakePublisher{}), done, fakeTracing{},
		appdelivery.SchedulerConfig{MaxFanouts: 1}, nopMetrics{})
	var rs []chat.ReactPush
	for rev := int64(1); rev <= 3; rev++ {
		rs = append(rs, chat.ReactPush{ConvID: 7, React: chat.ReactUpdate{ServerID: 2, Rev: rev},
			Pts: map[string]chat.UserPts{"bob": {Pts: 10 + rev, PtsCount: 1}}})
	}
	sched.ScheduleReact(context.Background(), rs...)
	sched.Wait()
	if want := []int64{7002, 7002, 7002}; !slices.Equal(done.rows, want) {
		t.Fatalf("outbox rows cleared = %v, want %v", done.rows, want)
	}
	if want := []int64{1, 2, 3}; !slices.Equal(done.revs, want) || done.kinds[0] != "react" {
		t.Fatalf("cleared revs %v kinds %v, want revs %v of kind react", done.revs, done.kinds, want)
	}
}
