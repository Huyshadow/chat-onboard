package chat_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// fixedLast supplies the newest server_id for receipt clamping.
type fixedLast int64

func (f fixedLast) LastServerID(context.Context, int64) (int64, error) { return int64(f), nil }

type fakeCursors struct {
	markedTo   int64
	moved      appchat.CursorMove
	moveCalls  [][2]int64 // delivered, read
	moveErr    error
	markCalled int
}

func (f *fakeCursors) MoveReceipts(_ context.Context, _ string, _, delivered, read int64) (appchat.CursorMove, error) {
	f.moveCalls = append(f.moveCalls, [2]int64{delivered, read})
	return f.moved, f.moveErr
}
func (f *fakeCursors) MarkRead(_ context.Context, _ string, _, seq int64) error {
	f.markCalled++
	f.markedTo = seq
	return nil
}

type fakeSenders struct {
	users []string
	calls int
}

func (f *fakeSenders) SendersIn(_ context.Context, _, _, _ int64, _ string) ([]string, error) {
	f.calls++
	return f.users, nil
}

type fakePublisher struct {
	rc    []chat.ReceiptState
	users [][]string
}

func (f *fakePublisher) DeliverReceipt(_ context.Context, rc chat.ReceiptState, users []string) error {
	f.rc = append(f.rc, rc)
	f.users = append(f.users, slices.Clone(users))
	return nil
}

// runner runs jobs inline, or refuses them when full.
type runner struct{ full bool }

func (r runner) Run(job func(context.Context)) bool {
	if r.full {
		return false
	}
	job(context.Background())
	return true
}

type receiptMetrics struct{ shed, loads int }

func (m *receiptMetrics) Shed()       { m.shed++ }
func (m *receiptMetrics) SenderLoad() { m.loads++ }

func receiptSvc(c *fakeCursors, s *fakeSenders, p *fakePublisher, r runner, m *receiptMetrics, last int64) *appchat.ReceiptService {
	return appchat.NewReceiptService(appchat.ReceiptDeps{
		Members: allMembers(true), LastIDs: fixedLast(last), Cursors: c, Senders: s, Publisher: p, Runner: r, Metrics: m,
	})
}

// TestReadIsClampedAndOwnReceiptExcluded: a READ past the newest server_id marks the newest server_id
// (a bogus huge value would pin the cursors forever), and the receipt goes to the senders of the
// covered range but never to the reader herself.
func TestReadIsClampedAndOwnReceiptExcluded(t *testing.T) {
	c := &fakeCursors{moved: appchat.CursorMove{DeliveredFrom: 0, DeliveredTo: 5, ReadFrom: 0, ReadTo: 5}}
	s := &fakeSenders{users: []string{"alice", "bob"}}
	p := &fakePublisher{}
	m := &receiptMetrics{}
	svc := receiptSvc(c, s, p, runner{}, m, 5)

	if err := svc.Read(context.Background(), identity.Caller{User: "alice", Device: "pc"}, 1, 999); err != nil {
		t.Fatal(err)
	}
	if c.markedTo != 5 || len(c.moveCalls) != 1 || c.moveCalls[0] != [2]int64{5, 5} {
		t.Fatalf("marked %d, moves %v: want the cursors clamped to 5", c.markedTo, c.moveCalls)
	}
	if len(p.rc) != 1 || !slices.Equal(p.users[0], []string{"bob"}) {
		t.Fatalf("receipt went to %v, want only bob (alice read her own message)", p.users)
	}
	if p.rc[0] != (chat.ReceiptState{ConvID: 1, User: "alice", DeliveredID: 5, ReadID: 5}) {
		t.Fatalf("receipt = %+v", p.rc[0])
	}
	if m.loads != 1 {
		t.Fatalf("sender loads = %d, want 1", m.loads)
	}

	// DELIVERED moves only the delivered cursor and does not touch the badge cursor.
	c2 := &fakeCursors{}
	if err := receiptSvc(c2, s, p, runner{}, m, 5).Delivered(context.Background(), identity.Caller{User: "alice"}, 1, 999); err != nil {
		t.Fatal(err)
	}
	if c2.markCalled != 0 || c2.moveCalls[0] != [2]int64{5, 0} {
		t.Fatalf("delivered: mark=%d moves=%v, want no mark and (5, 0)", c2.markCalled, c2.moveCalls)
	}
	if len(p.rc) != 1 {
		t.Fatal("a cursor that did not move must not notify anybody")
	}
}

// TestReceiptShedCounts: when the receipt bulkhead refuses the job the notification is dropped
// and counted, and the request still succeeds (receipts are best-effort).
func TestReceiptShedCounts(t *testing.T) {
	c := &fakeCursors{moved: appchat.CursorMove{DeliveredTo: 3, ReadTo: 3}}
	s := &fakeSenders{users: []string{"bob"}}
	p := &fakePublisher{}
	m := &receiptMetrics{}
	if err := receiptSvc(c, s, p, runner{full: true}, m, 3).Read(context.Background(), identity.Caller{User: "alice"}, 1, 3); err != nil {
		t.Fatal(err)
	}
	if m.shed != 1 || len(p.rc) != 0 || s.calls != 0 {
		t.Fatalf("shed=%d published=%d lookups=%d, want 1/0/0", m.shed, len(p.rc), s.calls)
	}
}

// Errors keep their meaning: a non-member is forbidden before anything is stored; a cursor
// store error is a retry.
func TestReceiptErrors(t *testing.T) {
	c := &fakeCursors{}
	svc := appchat.NewReceiptService(appchat.ReceiptDeps{Members: allMembers(false), LastIDs: fixedLast(1), Cursors: c,
		Senders: &fakeSenders{}, Publisher: &fakePublisher{}, Runner: runner{}, Metrics: &receiptMetrics{}})
	if err := svc.Read(context.Background(), identity.Caller{User: "mallory"}, 1, 1); !errors.Is(err, appchat.ErrForbidden) || c.markCalled != 0 {
		t.Fatalf("err = %v, marks = %d", err, c.markCalled)
	}
	c = &fakeCursors{moveErr: errors.New("redis down")}
	if err := receiptSvc(c, &fakeSenders{}, &fakePublisher{}, runner{}, &receiptMetrics{}, 1).Delivered(context.Background(), identity.Caller{User: "a"}, 1, 1); !errors.Is(err, appchat.ErrRetry) {
		t.Fatalf("err = %v, want ErrRetry", err)
	}
}

// allMembers answers every membership question with the same value.
type allMembers bool

func (a allMembers) IsMember(context.Context, int64, string) (bool, error) { return bool(a), nil }
