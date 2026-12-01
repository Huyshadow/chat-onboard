package delivery

import (
	"context"
	"sort"
	"testing"

	"github.com/huydang/backend/internal/domain/chat"
	"github.com/huydang/backend/internal/domain/reaction"
)

// TestSignalTargetsAllMemberDevicesButSender (v10): a REACT_SIGNAL goes to every device of every
// member except the device that sent the batch (its ACK carries the counts). The sender's OTHER
// device is a target. Targets carry no pts: a signal is not in the log. One publish per call, with
// the conversation, the member count (the CS throttle needs it) and the items.
func TestSignalTargetsAllMemberDevicesButSender(t *testing.T) {
	pub := &fakePublisher{}
	rc := &fakeRecipients{}
	f := NewFanout(fakeMembers{"alice", "bob", "carol"}, rc, pub)
	items := []chat.ReactSignalItem{{Msg: 3, Rev: 5, By: "alice", Effect: "big"}}
	if err := f.DeliverReactSignal(context.Background(), 7, 3, reaction.Actor{User: "alice", Device: "phone"}, items); err != nil {
		t.Fatal(err)
	}
	var got []string
	for node, ts := range pub.byNode {
		for _, tg := range ts {
			got = append(got, node+"/"+tg.User+"/"+tg.Device)
			if tg.Update.Pts != 0 {
				t.Errorf("%s has pts %d; a signal is not in the log", tg.User, tg.Update.Pts)
			}
		}
	}
	sort.Strings(got)
	want := []string{"cs-1/alice/laptop", "cs-2/bob/pc", "cs-2/carol/pc"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("targets = %v, want %v (everyone but alice/phone)", got, want)
	}
	if pub.signalConv != 7 || pub.signalMembers != 3 || len(pub.signalItems) != 1 || pub.signalItems[0] != items[0] {
		t.Fatalf("published conv %d members %d items %+v", pub.signalConv, pub.signalMembers, pub.signalItems)
	}
}

// TestSignalNobodyElseOnline: the sender's own device is the only one online: nothing is published.
func TestSignalNobodyElseOnline(t *testing.T) {
	pub := &fakePublisher{}
	f := NewFanout(fakeMembers{"bob"}, &onlyPhone{}, pub)
	if err := f.DeliverReactSignal(context.Background(), 7, 1, reaction.Actor{User: "alice", Device: "phone"}, []chat.ReactSignalItem{{Msg: 1, Rev: 1}}); err != nil {
		t.Fatal(err)
	}
	if pub.byNode != nil {
		t.Fatalf("published %v", pub.byNode)
	}
}

type onlyPhone struct{ fakeRecipients }

func (onlyPhone) Locate(context.Context, []string) ([]Session, error) {
	return []Session{{User: "alice", Device: "phone", Node: "cs-1"}}, nil
}
