package chat_test

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
)

// fixedSeq supplies the primary's committed sequence for receipt clamping.
type fixedSeq int64

func (f fixedSeq) MaxSeq(context.Context, int64) (int64, error) { return int64(f), nil }

type fakeCursors struct {
	markedTo   int64
	moved      appchat.CursorMove
	moveCalls  [][2]int64 // delivered, read
	moveErr    error
	markCalled int
}

func (f *fakeCursors) MoveReceipts(_ context.Context, _ string, _, delivered, read, _ int64) (appchat.CursorMove, error) {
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

// fakeReads is my own READ log (AppendRead): it answers moved/pts and records each call.
type fakeReads struct {
	calls []int64 // up_to of each call
	user  string
	at    time.Time
	moved bool
	pts   chat.UserPts
	err   error
}

func (f *fakeReads) AppendRead(_ context.Context, user string, _, upTo int64, at time.Time) (bool, chat.UserPts, error) {
	f.calls, f.user, f.at = append(f.calls, upTo), user, at
	return f.moved, f.pts, f.err
}

// fakePusher records the pushes of my own log's updates to my other devices.
type fakePusher struct {
	users, except []string
	ups           []chat.Update
}

func (f *fakePusher) PushUpdate(_ context.Context, user, exceptDevice string, u chat.Update) error {
	f.users, f.except, f.ups = append(f.users, user), append(f.except, exceptDevice), append(f.ups, u)
	return nil
}

func receiptSvc(c *fakeCursors, s *fakeSenders, p *fakePublisher, r runner, m *receiptMetrics, last int64) *appchat.ReceiptService {
	return receiptSvcWith(c, s, p, r, m, last, &fakeReads{}, &fakePusher{}) // the read log is the tests below
}

var readClock = time.UnixMilli(1_764_000_000_000)

func receiptSvcWith(c *fakeCursors, s *fakeSenders, p *fakePublisher, r runner, m *receiptMetrics, last int64,
	reads *fakeReads, push *fakePusher) *appchat.ReceiptService {
	return appchat.NewReceiptService(appchat.ReceiptDeps{
		Members: allMembers(true), Seqs: fixedSeq(last), Cursors: c, Senders: s, Publisher: p, Runner: r, Metrics: m,
		Reads: reads, Pusher: push, Now: func() time.Time { return readClock },
	})
}

// TestReadIsClampedAndOwnReceiptExcluded: a READ past the last real seq marks the last real seq
// (a bogus huge value would pin the cursors forever), and the receipt goes to the senders of the
// covered range but never to the reader herself.
func TestReadIsClampedAndOwnReceiptExcluded(t *testing.T) {
	c := &fakeCursors{moved: appchat.CursorMove{DeliveredFrom: 0, DeliveredTo: 5, ReadFrom: 0, ReadTo: 5}}
	s := &fakeSenders{users: []string{"alice", "bob"}}
	p := &fakePublisher{}
	m := &receiptMetrics{}
	svc := receiptSvc(c, s, p, runner{}, m, 5)

	if _, err := svc.Read(context.Background(), identity.Caller{User: "alice", Device: "pc"}, 1, 999); err != nil {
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
	if _, err := receiptSvc(c, s, p, runner{full: true}, m, 3).Read(context.Background(), identity.Caller{User: "alice"}, 1, 3); err != nil {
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
	svc := appchat.NewReceiptService(appchat.ReceiptDeps{Members: allMembers(false), Seqs: fixedSeq(1), Cursors: c,
		Senders: &fakeSenders{}, Publisher: &fakePublisher{}, Runner: runner{}, Metrics: &receiptMetrics{}})
	if _, err := svc.Read(context.Background(), identity.Caller{User: "mallory"}, 1, 1); !errors.Is(err, appchat.ErrForbidden) || c.markCalled != 0 {
		t.Fatalf("err = %v, marks = %d", err, c.markCalled)
	}
	c = &fakeCursors{moveErr: errors.New("redis down")}
	if err := receiptSvc(c, &fakeSenders{}, &fakePublisher{}, runner{}, &receiptMetrics{}, 1).Delivered(context.Background(), identity.Caller{User: "a"}, 1, 1); !errors.Is(err, appchat.ErrRetry) {
		t.Fatalf("err = %v, want ErrRetry", err)
	}
}

// TestReadClampedToLastServerID (v1/3): a READ past the last server_id is written to my log at
// the last server_id, never above (one bogus value would pin read_id forever).
func TestReadClampedToLastServerID(t *testing.T) {
	reads := &fakeReads{moved: true, pts: chat.UserPts{Pts: 104, PtsCount: 1}}
	svc := receiptSvcWith(&fakeCursors{}, &fakeSenders{}, &fakePublisher{}, runner{}, &receiptMetrics{}, 62, reads, &fakePusher{})
	res, err := svc.Read(context.Background(), identity.Caller{User: "me", Device: "laptop"}, 1, 999)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(reads.calls, []int64{62}) || reads.user != "me" || !reads.at.Equal(readClock) {
		t.Fatalf("AppendRead calls %v by %q at %v, want one at 62 by me", reads.calls, reads.user, reads.at)
	}
	if res != (appchat.ReadResult{Pts: 104, PtsCount: 1, UpTo: 62}) {
		t.Fatalf("result = %+v, want pts 104 up to 62", res)
	}
}

// TestReadPushedToOtherDevicesNotSender (v1/3, Review Focus 2): a READ that moved pushes its
// `read` update (my log's pts, up_to and read_at) to my other devices, never to the device that
// sent it (that one gets READ_ACK); one that did not move pushes nothing and returns no pts.
func TestReadPushedToOtherDevicesNotSender(t *testing.T) {
	reads := &fakeReads{moved: true, pts: chat.UserPts{Pts: 104, PtsCount: 1}}
	push := &fakePusher{}
	svc := receiptSvcWith(&fakeCursors{}, &fakeSenders{}, &fakePublisher{}, runner{}, &receiptMetrics{}, 62, reads, push)
	if _, err := svc.Read(context.Background(), identity.Caller{User: "me", Device: "laptop"}, 9, 62); err != nil {
		t.Fatal(err)
	}
	want := chat.Update{Pts: 104, PtsCount: 1, Kind: chat.UpdateRead, ConvID: 9, ServerID: 62,
		Read: &chat.ReadInfo{UpTo: 62, ReadAt: readClock.UnixMilli()}}
	if len(push.ups) != 1 || push.users[0] != "me" || push.except[0] != "laptop" ||
		push.ups[0].Read == nil || *push.ups[0].Read != *want.Read {
		t.Fatalf("pushes %+v to %v except %v, want one read update to me except laptop", push.ups, push.users, push.except)
	}
	got := push.ups[0]
	got.Read, want.Read = nil, nil
	if got != want {
		t.Fatalf("pushed %+v, want %+v", got, want)
	}

	reads.moved, reads.pts = false, chat.UserPts{}
	res, err := svc.Read(context.Background(), identity.Caller{User: "me", Device: "laptop"}, 9, 62)
	if err != nil || res.Pts != 0 || res.PtsCount != 0 || len(push.ups) != 1 {
		t.Fatalf("a READ that did not move: %+v %v, %d pushes; want pts 0 and no push", res, err, len(push.ups))
	}
}

// TestReadLogErrorIsRetry: when my READ can't be written to Postgres the caller retries; the live
// receipt cursors are not moved ahead of it.
func TestReadLogErrorIsRetry(t *testing.T) {
	c := &fakeCursors{}
	reads := &fakeReads{err: errors.New("pg down")}
	svc := receiptSvcWith(c, &fakeSenders{}, &fakePublisher{}, runner{}, &receiptMetrics{}, 5, reads, &fakePusher{})
	if _, err := svc.Read(context.Background(), identity.Caller{User: "me", Device: "pc"}, 1, 5); !errors.Is(err, appchat.ErrRetry) {
		t.Fatalf("err = %v, want ErrRetry", err)
	}
	if len(c.moveCalls) != 0 {
		t.Fatalf("receipt cursors moved %v before the READ was durable", c.moveCalls)
	}
}
