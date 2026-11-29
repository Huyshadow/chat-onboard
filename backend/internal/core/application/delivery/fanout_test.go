package delivery

import (
	"context"
	"sort"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
)

type fakeMembers []string

func (f fakeMembers) Members(context.Context, int64) ([]string, error) { return f, nil }

// fakeRecipients finds two devices per user, alice/phone and alice/laptop on node cs-1, everyone
// else's pc on cs-2. It remembers which users it was asked about.
type fakeRecipients struct{ asked []string }

func (f *fakeRecipients) BumpAndLocate(_ context.Context, users []string, _ chat.Message) ([]Session, error) {
	f.asked = append([]string(nil), users...)
	return f.Locate(context.Background(), users)
}

func (f *fakeRecipients) Locate(_ context.Context, users []string) ([]Session, error) {
	var out []Session
	for _, u := range users {
		if u == "alice" {
			out = append(out, Session{User: u, Device: "phone", Node: "cs-1"}, Session{User: u, Device: "laptop", Node: "cs-1"})
			continue
		}
		out = append(out, Session{User: u, Device: "pc", Node: "cs-2"})
	}
	return out, nil
}

type fakePublisher struct{ byNode map[string][]Target }

func (f *fakePublisher) PublishMessage(_ context.Context, _ chat.Message, byNode map[string][]Target) error {
	f.byNode = byNode
	return nil
}
func (f *fakePublisher) PublishReceipt(context.Context, chat.ReceiptState, map[string][]Target) error {
	return nil
}
func (f *fakePublisher) PublishUpdate(_ context.Context, byNode map[string][]Target) error {
	f.byNode = byNode
	return nil
}

// TestPushUpdateSkipsSendingDevice (v1/3): my READ's `read` update goes to my other devices at
// its pts, never to the device that sent the READ (it gets READ_ACK) and never to anyone else.
func TestPushUpdateSkipsSendingDevice(t *testing.T) {
	pub := &fakePublisher{}
	f := NewFanout(fakeMembers{"alice", "bob"}, &fakeRecipients{}, pub)
	u := chat.Update{Pts: 104, PtsCount: 1, Kind: chat.UpdateRead, ConvID: 7, ServerID: 62, Read: &chat.ReadInfo{UpTo: 62, ReadAt: 9}}
	if err := f.PushUpdate(context.Background(), "alice", "laptop", u); err != nil {
		t.Fatal(err)
	}
	got := pub.byNode["cs-1"]
	if len(pub.byNode) != 1 || len(got) != 1 || got[0].User != "alice" || got[0].Device != "phone" ||
		got[0].Update.Pts != 104 || got[0].Update.Read == nil || got[0].Update.Read.UpTo != 62 {
		t.Fatalf("targets = %+v, want only alice/phone with the read update", pub.byNode)
	}
}

// TestFanoutPerUserPts (spec §6.1): one message in a 3-member conversation lands at a different pts
// in each member's log. Every target's update carries ITS user's pts, kind and the message; the
// sending device is skipped (its ACK carries its pts) but the sender's other device is not.
func TestFanoutPerUserPts(t *testing.T) {
	m := chat.Message{ConvID: 7, ServerID: 3, Sender: "alice", SenderDevice: "phone", Body: "hi",
		Pts: map[string]chat.UserPts{"alice": {Pts: 40, PtsCount: 1}, "bob": {Pts: 5, PtsCount: 1}, "carol": {Pts: 12, PtsCount: 1}}}
	rc := &fakeRecipients{}
	pub := &fakePublisher{}
	f := NewFanout(fakeMembers{"alice", "bob", "carol"}, rc, pub)
	if err := f.Deliver(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	got := map[string]chat.Update{}
	for _, ts := range pub.byNode {
		for _, tg := range ts {
			got[tg.User+"/"+tg.Device] = tg.Update
		}
	}
	if _, ok := got["alice/phone"]; ok {
		t.Fatal("the sending device got a push; its ACK carries its pts")
	}
	want := map[string]int64{"alice/laptop": 40, "bob/pc": 5, "carol/pc": 12}
	if len(got) != len(want) {
		t.Fatalf("targets = %v, want %v", got, want)
	}
	for dev, pts := range want {
		u := got[dev]
		if u.Pts != pts || u.PtsCount != 1 || u.Kind != chat.UpdateMessage || u.ConvID != 7 || u.ServerID != 3 ||
			u.Message == nil || u.Message.Body != "hi" {
			t.Fatalf("%s update = %+v, want pts %d count 1 kind message with the message", dev, u, pts)
		}
	}
}

// TestFanoutRecallKindAndLogMembers: a recall is pushed with kind recall, and fan-out reaches the
// users whose log holds the write (m.Pts), even when the membership cache is stale; a member with
// no update in its log gets no push.
func TestFanoutRecallKindAndLogMembers(t *testing.T) {
	m := chat.Message{ConvID: 7, ServerID: 4, Sender: "alice", SenderDevice: "phone", Kind: "recall", RefSeq: 3,
		Pts: map[string]chat.UserPts{"alice": {Pts: 41, PtsCount: 1}, "dave": {Pts: 2, PtsCount: 1}}}
	rc := &fakeRecipients{}
	pub := &fakePublisher{}
	f := NewFanout(fakeMembers{"alice", "bob"}, rc, pub) // stale cache: bob left, dave joined
	if err := f.Deliver(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	sort.Strings(rc.asked)
	if len(rc.asked) != 2 || rc.asked[0] != "alice" || rc.asked[1] != "dave" {
		t.Fatalf("located users = %v, want the log's [alice dave]", rc.asked)
	}
	for _, ts := range pub.byNode {
		for _, tg := range ts {
			if tg.User == "bob" {
				t.Fatal("bob has no update in his log but got a push")
			}
			if tg.Update.Kind != chat.UpdateRecall {
				t.Fatalf("%s/%s kind = %q, want recall", tg.User, tg.Device, tg.Update.Kind)
			}
		}
	}
}

// TestDeliverReactPushesEveryDeviceAtItsOwnPts (v1/4, R5): a react update goes to every device of
// every member in the update's pts map, the tapping member's devices included, each at its own
// user's pts. A user with no pts (not in the log) gets nothing, and no read cursor moves.
func TestDeliverReactPushesEveryDeviceAtItsOwnPts(t *testing.T) {
	r := chat.ReactPush{ConvID: 7, React: chat.ReactUpdate{ServerID: 3, Rev: 5,
		Rows: []chat.Reaction{{User: "alice", ReactKey: "like", Count: 2}},
		Op:   &chat.ReactOpInfo{User: "alice", Device: "phone", ClientReactID: "r-1", ReactKey: "like", Op: "add", Rev: 5}},
		Pts: map[string]chat.UserPts{"alice": {Pts: 40, PtsCount: 1}, "bob": {Pts: 5, PtsCount: 1}}}
	rc := &fakeRecipients{}
	pub := &fakePublisher{}
	f := NewFanout(fakeMembers{"alice", "bob", "carol"}, rc, pub)
	if err := f.DeliverReact(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	got := map[string]chat.Update{}
	for _, ts := range pub.byNode {
		for _, tg := range ts {
			got[tg.User+"/"+tg.Device] = tg.Update
		}
	}
	want := map[string]int64{"alice/phone": 40, "alice/laptop": 40, "bob/pc": 5}
	if len(got) != len(want) {
		t.Fatalf("targets = %v, want %v", got, want)
	}
	for dev, pts := range want {
		u := got[dev]
		if u.Pts != pts || u.PtsCount != 1 || u.Kind != chat.UpdateReact || u.ConvID != 7 || u.ServerID != 3 || u.Rev != 5 ||
			u.React == nil || u.React.Op == nil || u.React.Op.ClientReactID != "r-1" || len(u.React.Rows) != 1 {
			t.Fatalf("%s update = %+v, want the react update at pts %d", dev, u, pts)
		}
	}
	if len(rc.asked) != 0 {
		t.Fatalf("BumpAndLocate asked about %v; a react moves no read cursor", rc.asked)
	}
}
