package delivery_test

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/core/application/delivery"
	"github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/queue"
)

type fakeRecipients struct {
	bumps    []delivery.Bump
	sessions []delivery.Session
}

func (r *fakeRecipients) Bump(_ context.Context, b []delivery.Bump) error {
	r.bumps = append(r.bumps, b...)
	return nil
}
func (r *fakeRecipients) Locate(context.Context, []string) ([]delivery.Session, error) {
	return r.sessions, nil
}

type fakePublisher struct {
	pushes map[string][]delivery.DevicePush
	sync   map[string][]delivery.Target
}

func (p *fakePublisher) PublishReceipt(context.Context, chat.ReceiptState, map[string][]delivery.Target) error {
	return nil
}
func (p *fakePublisher) PublishPush(_ context.Context, byNode map[string][]delivery.DevicePush) error {
	p.pushes = byNode
	return nil
}
func (p *fakePublisher) PublishSyncNeeded(_ context.Context, byNode map[string][]delivery.Target) error {
	p.sync = byNode
	return nil
}

type fakeHeads map[queue.Device]int64

func (h fakeHeads) SetHeads(_ context.Context, heads map[queue.Device]int64) error {
	for d, n := range heads {
		h[d] = n
	}
	return nil
}

var bob, bobPhone, carol = queue.Device{User: "bob", Device: "pc"}, queue.Device{User: "bob", Device: "phone"}, queue.Device{User: "carol", Device: "pc"}

func msgEntry(action, serverID int64) queue.Entry {
	m := chat.Message{ConvID: 1, ServerID: serverID, Sender: "alice", SenderDevice: "phone", TS: 5}
	return queue.Entry{ActionID: action, Kind: queue.KindMsg, ConvID: 1, ServerID: serverID, Msg: &m}
}

// TestPushGoesToOnlineDevicesByNode: each online device gets its own entries through the CS node
// that holds its socket; an offline device (no session) gets nothing pushed.
func TestPushGoesToOnlineDevicesByNode(t *testing.T) {
	r := &fakeRecipients{sessions: []delivery.Session{{User: "bob", Device: "pc", Node: "cs-1"}, {User: "carol", Device: "pc", Node: "cs-2"}}}
	p := &fakePublisher{}
	ps := delivery.NewPusher(r, p, fakeHeads{})
	err := ps.Push(context.Background(), []fanout.Appended{
		{Device: bob, Entries: []queue.Entry{msgEntry(3, 900)}},
		{Device: bobPhone, Entries: []queue.Entry{msgEntry(8, 900)}},
		{Device: carol, Entries: []queue.Entry{msgEntry(1, 900)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(p.pushes) != 2 || len(p.pushes["cs-1"]) != 1 || p.pushes["cs-1"][0].Target != (delivery.Target{User: "bob", Device: "pc"}) ||
		p.pushes["cs-1"][0].Entries[0].ActionID != 3 || p.pushes["cs-2"][0].Entries[0].ActionID != 1 {
		t.Fatalf("pushes = %+v, want bob/pc's action 3 on cs-1 and carol's action 1 on cs-2, nothing for offline bob/phone", p.pushes)
	}
}

// TestHeadsRecordEveryDeviceAndBumpInbox: every device's newest action_id is recorded (online or
// not, pushed or SYNC_NEEDED), and each message bumps its members' sidebar once.
func TestHeadsRecordEveryDeviceAndBumpInbox(t *testing.T) {
	r := &fakeRecipients{}
	h := fakeHeads{}
	ps := delivery.NewPusher(r, &fakePublisher{}, h)
	err := ps.Heads(context.Background(), []fanout.Appended{
		{Device: bob, Entries: []queue.Entry{msgEntry(3, 900), msgEntry(4, 901)}},
		{Device: bobPhone, Entries: []queue.Entry{msgEntry(8, 900), msgEntry(9, 901)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if h[bob] != 4 || h[bobPhone] != 9 {
		t.Fatalf("heads = %v, want bob/pc 4, bob/phone 9", h)
	}
	if len(r.bumps) != 2 {
		t.Fatalf("bumps = %+v, want one per (user, message): bob for 900 and 901", r.bumps)
	}
}
