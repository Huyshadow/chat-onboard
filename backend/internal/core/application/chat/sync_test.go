package chat_test

import (
	"context"
	"errors"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/identity"
	"github.com/huydang/backend/internal/domain/queue"
)

type fakeQueue struct {
	pulled   []int64
	limit    int
	asked    []queue.Range
	device   queue.Device
	pullErr  error
	register int
}

func (q *fakeQueue) Pull(_ context.Context, d queue.Device, from int64, limit int) (appchat.PullPage, error) {
	q.device, q.limit = d, limit
	q.pulled = append(q.pulled, from)
	return appchat.PullPage{LastActionID: 9}, q.pullErr
}
func (q *fakeQueue) Entries(_ context.Context, d queue.Device, rs []queue.Range) ([]queue.Entry, error) {
	q.device, q.asked = d, rs
	return []queue.Entry{{ActionID: rs[0].From}}, nil
}
func (q *fakeQueue) RegisterDevice(_ context.Context, user, device string) (int64, error) {
	q.register++
	return 4, nil
}

type fakeHistory struct{ before int64 }

func (h *fakeHistory) History(_ context.Context, conv, before int64, limit int) ([]chat.Message, bool, error) {
	h.before = before
	return []chat.Message{{ConvID: conv, ServerID: before - 1}}, true, nil
}

type fakeReceipts struct{ redis, pg []chat.ReceiptState }

func (r fakeReceipts) List(context.Context, string, int) ([]chat.InboxItem, error) { return nil, nil }
func (r fakeReceipts) Receipts(context.Context, int64) ([]chat.ReceiptState, error) {
	return r.redis, nil
}

type pgReceipts []chat.ReceiptState

func (p pgReceipts) Receipts(context.Context, int64) ([]chat.ReceiptState, error) { return p, nil }

func syncSvc(member bool, q *fakeQueue, h *fakeHistory, r fakeReceipts) *appchat.SyncService {
	return appchat.NewSyncService(appchat.SyncDeps{Members: allMembers(member), Queue: q, History: h, Inbox: r,
		Stored: pgReceipts(r.pg), Devices: q})
}

var bobPC = identity.Caller{User: "bob", Device: "pc"}

// TestPullIsTheCallersQueue: a device can only read its own queue, page size capped at 200.
func TestPullIsTheCallersQueue(t *testing.T) {
	q := &fakeQueue{}
	page, err := syncSvc(true, q, &fakeHistory{}, fakeReceipts{}).Pull(context.Background(), bobPC, 7, 5000)
	if err != nil || page.LastActionID != 9 {
		t.Fatalf("pull = %+v, %v", page, err)
	}
	if q.device != (queue.Device{User: "bob", Device: "pc"}) || q.pulled[0] != 7 || q.limit != appchat.MaxPullPage {
		t.Fatalf("pulled %v from %v limit %d, want bob/pc from 7 limit %d", q.pulled, q.device, q.limit, appchat.MaxPullPage)
	}
	if _, err := syncSvc(true, q, &fakeHistory{}, fakeReceipts{}).Pull(context.Background(), bobPC, -1, 10); !errors.Is(err, appchat.ErrBadRequest) {
		t.Fatalf("pull from -1: %v, want ErrBadRequest", err)
	}
}

// TestVerifyCapsIds: VERIFY asks for at most 200 ids, in well-formed ranges.
func TestVerifyCapsIds(t *testing.T) {
	q := &fakeQueue{}
	svc := syncSvc(true, q, &fakeHistory{}, fakeReceipts{})
	if _, err := svc.Verify(context.Background(), bobPC, []queue.Range{{From: 1, To: 500}}); !errors.Is(err, appchat.ErrBadRequest) {
		t.Fatalf("500 ids: %v, want ErrBadRequest", err)
	}
	for _, bad := range [][]queue.Range{nil, {{From: 5, To: 4}}, {{From: 0, To: 3}}} {
		if _, err := svc.Verify(context.Background(), bobPC, bad); !errors.Is(err, appchat.ErrBadRequest) {
			t.Fatalf("ranges %v: %v, want ErrBadRequest", bad, err)
		}
	}
	got, err := svc.Verify(context.Background(), bobPC, []queue.Range{{From: 3, To: 4}})
	if err != nil || len(got) != 1 || q.device.User != "bob" {
		t.Fatalf("verify = %v, %v", got, err)
	}
}

// TestHistoryNeedsMembership: SYNC_BATCH is conversation-scoped, so a non-member is refused.
func TestHistoryNeedsMembership(t *testing.T) {
	if _, _, err := syncSvc(false, &fakeQueue{}, &fakeHistory{}, fakeReceipts{}).History(context.Background(), bobPC, 1, 0, 50); !errors.Is(err, appchat.ErrForbidden) {
		t.Fatalf("err = %v, want ErrForbidden", err)
	}
	h := &fakeHistory{}
	page, more, err := syncSvc(true, &fakeQueue{}, h, fakeReceipts{}).History(context.Background(), bobPC, 1, 500, 50)
	if err != nil || !more || len(page) != 1 || h.before != 500 {
		t.Fatalf("history = %v more=%v err=%v before=%d", page, more, err, h.before)
	}
}

// TestHistoryReceiptsFallBackToPostgres: a flushed Redis answers nothing; the durable copy is used,
// and the caller's own cursors are never in the snapshot.
func TestHistoryReceiptsFallBackToPostgres(t *testing.T) {
	r := fakeReceipts{pg: []chat.ReceiptState{{User: "alice", ReadID: 5}, {User: "bob", ReadID: 6}}}
	got, err := syncSvc(true, &fakeQueue{}, &fakeHistory{}, r).Receipts(context.Background(), bobPC, 1)
	if err != nil || len(got) != 1 || got[0].User != "alice" {
		t.Fatalf("receipts = %+v, %v; want alice's only", got, err)
	}
}

// TestRegisterDevice: HELLO registers the calling device and reads its head.
func TestRegisterDevice(t *testing.T) {
	q := &fakeQueue{}
	if head, err := syncSvc(true, q, &fakeHistory{}, fakeReceipts{}).Register(context.Background(), bobPC); err != nil || head != 4 || q.register != 1 {
		t.Fatalf("register = %d, %v (calls %d)", head, err, q.register)
	}
}
