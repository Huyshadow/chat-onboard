package postgres

import (
	"context"
	"errors"
	"fmt"
	"testing"

	appchat "github.com/huydang/backend/internal/core/application/chat"
	"github.com/huydang/backend/internal/domain/queue"
)

// queueOf5 gives bob/pc five queue entries (messages 801..805 from alice) through the real
// save + drain path, and returns the fixture and bob.
func queueOf5(t *testing.T) (fanFixture, queue.Device) {
	t.Helper()
	alice, bob := queue.Device{User: uniq("al"), Device: "pc"}, queue.Device{User: uniq("bo"), Device: "pc"}
	f := newFanFixture(t, alice, bob)
	p := queue.PartitionOf(bob.User, bob.Device)
	for i := 1; i <= 5; i++ {
		f.send(t, alice, fmt.Sprint("q", i), int64(800+i), p)
	}
	if _, _, err := f.fan.Drain(context.Background(), p, 100); err != nil {
		t.Fatal(err)
	}
	return f, bob
}

func actionIDs(es []queue.Entry) []int64 {
	out := make([]int64, len(es))
	for i, e := range es {
		out[i] = e.ActionID
	}
	return out
}

// TestPullPagesFromAckPoint: PULL returns the entries after from_action_id, a page at a time, and
// the device's newest action_id.
func TestPullPagesFromAckPoint(t *testing.T) {
	f, bob := queueOf5(t)
	q := NewQueue(f.Pool)
	page, err := q.Pull(context.Background(), bob, 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(actionIDs(page.Entries)) != "[3 4]" || !page.HasMore || page.LastActionID != 5 {
		t.Fatalf("page = %v more=%v last=%d, want [3 4] more, last 5", actionIDs(page.Entries), page.HasMore, page.LastActionID)
	}
	page, err = q.Pull(context.Background(), bob, 4, 10)
	if err != nil || fmt.Sprint(actionIDs(page.Entries)) != "[5]" || page.HasMore {
		t.Fatalf("last page = %v more=%v err=%v, want [5] no more", actionIDs(page.Entries), page.HasMore, err)
	}
}

// TestPullJoinsMessage: each msg entry carries its message, client_msg_id included, so the
// receiving device stores it in one step.
func TestPullJoinsMessage(t *testing.T) {
	f, bob := queueOf5(t)
	page, err := NewQueue(f.Pool).Pull(context.Background(), bob, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	e := page.Entries[0]
	if e.Kind != queue.KindMsg || e.Msg == nil || e.Msg.Body != "b-q1" || e.Msg.ClientMsgID != "q1" || e.ServerID != 801 {
		t.Fatalf("entry 1 = %+v msg %+v, want message q1 (801)", e, e.Msg)
	}
}

// TestPullEmptyQueue: a device with nothing queued (a new device starts at the server head) gets
// an empty page and last_action_id 0.
func TestPullEmptyQueue(t *testing.T) {
	f := newFanFixture(t, queue.Device{User: uniq("new"), Device: "pc"})
	page, err := NewQueue(f.Pool).Pull(context.Background(), queue.Device{User: uniq("never"), Device: "x"}, 0, 10)
	if err != nil || len(page.Entries) != 0 || page.HasMore || page.LastActionID != 0 {
		t.Fatalf("page = %+v err=%v, want empty", page, err)
	}
}

// TestPullBelowEvictedIsEvicted: a device asking from below evicted_upto gets ErrEvicted (it must
// refill its chats from history). Nothing evicts yet; the head is set by hand.
func TestPullBelowEvictedIsEvicted(t *testing.T) {
	f, bob := queueOf5(t)
	exec(t, fmt.Sprintf(`UPDATE device_queue_head SET evicted_upto = 3 WHERE user_id = '%s' AND device_id = '%s'`, bob.User, bob.Device))
	if _, err := NewQueue(f.Pool).Pull(context.Background(), bob, 2, 10); !errors.Is(err, appchat.ErrEvicted) {
		t.Fatalf("pull from 2 with evicted_upto 3: err = %v, want ErrEvicted", err)
	}
	if _, err := NewQueue(f.Pool).Pull(context.Background(), bob, 3, 10); err != nil {
		t.Fatalf("pull from 3 with evicted_upto 3: %v", err)
	}
}

// TestVerifyReturnsOnlyAskedRanges: VERIFY names the holes; PUSH_MISS carries exactly those.
func TestVerifyReturnsOnlyAskedRanges(t *testing.T) {
	f, bob := queueOf5(t)
	got, err := NewQueue(f.Pool).Entries(context.Background(), bob, []queue.Range{{From: 2, To: 2}, {From: 4, To: 5}})
	if err != nil || fmt.Sprint(actionIDs(got)) != "[2 4 5]" {
		t.Fatalf("entries = %v err=%v, want [2 4 5]", actionIDs(got), err)
	}
	if got[0].Msg == nil || got[0].Msg.ClientMsgID != "q2" {
		t.Fatalf("entry 2 does not carry its message: %+v", got[0])
	}
}
