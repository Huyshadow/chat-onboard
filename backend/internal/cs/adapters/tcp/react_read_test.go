package tcp

import (
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// reactRead writes one REACT_READ and reads its answer: a READ_ACK with the `react` field.
func (c *client) reactRead(its ...proto.ReactReadItem) proto.ReactReadAck {
	c.t.Helper()
	c.write(proto.ReactRead, proto.ReactReadMsg{Items: its})
	var a proto.ReadAckMsg
	c.expect(proto.ReadAck, &a)
	if a.React == nil {
		c.t.Fatalf("READ_ACK %+v has no react field", a)
	}
	return *a.React
}

// TestReactReadPushedToMyOtherDevices (v1/5, R6): alice's phone sends REACT_READ for a reaction bob
// made. The phone gets READ_ACK {react: items with my pts}; alice's laptop gets a `react_read`
// update at THAT pts in a MSG_BATCH; the phone gets no push of it; bob, who is in the chat, gets
// nothing: the update is in alice's log only.
func TestReactReadPushedToMyOtherDevices(t *testing.T) {
	s := startStackFull(t)
	phone, laptop, bob := dial(t, s.addr, "alice", "phone"), dial(t, s.addr, "alice", "laptop"), dial(t, s.addr, "bob", "pc")
	msg := phone.sendOne(1, proto.SendItem{ClientMsgID: "c-1", Body: "hi"})
	laptop.readUpdates(1, 3*time.Second)
	bob.readUpdates(1, 3*time.Second)
	bob.reactBatch(1, []proto.ReactItem{{ClientReactID: "t-1", ReactKey: "like", Op: "add", ServerID: msg.ServerID}})
	for _, c := range []*client{phone, laptop, bob} {
		if got := c.readUpdates(1, 3*time.Second); len(got) != 1 || got[0].Kind != proto.UpdateReact {
			t.Fatalf("want the react update, got %+v", got)
		}
	}

	ack := phone.reactRead(proto.ReactReadItem{ConvID: 1, ServerID: msg.ServerID, Rev: 1})
	if len(ack.Items) != 1 || ack.Items[0].ConvID != 1 || ack.Items[0].ServerID != msg.ServerID ||
		ack.Items[0].Pts == 0 || ack.Items[0].PtsCount != 1 {
		t.Fatalf("READ_ACK react = %+v, want one item with my pts", ack)
	}
	got := laptop.readUpdates(1, 3*time.Second)
	if len(got) != 1 {
		t.Fatalf("laptop got %+v, want the react_read update", got)
	}
	u := got[0]
	if u.Kind != proto.UpdateReactRead || u.ConvID != 1 || u.ServerID != msg.ServerID || u.Pts != ack.Items[0].Pts ||
		u.PtsCount != 1 || u.ReactRead == nil || *u.ReactRead != (proto.ReactReadInfo{ServerID: msg.ServerID, Rev: 1}) {
		t.Fatalf("laptop update = %+v (react_read %+v), want react_read at pts %d, rev 1", u, u.ReactRead, ack.Items[0].Pts)
	}
	phone.none(500 * time.Millisecond) // not the sending device: its answer is the READ_ACK
	bob.none(200 * time.Millisecond)   // not in bob's log
}

// TestReactReadOver50RejectedOnSocket: an empty or oversized REACT_READ is bad_request and nothing
// is written; the socket stays open.
func TestReactReadOver50RejectedOnSocket(t *testing.T) {
	st := startStack(t)
	c := dial(t, st, "alice", "phone")
	for _, n := range []int{0, proto.ReactReadMax + 1} {
		its := make([]proto.ReactReadItem, n)
		for i := range its {
			its[i] = proto.ReactReadItem{ConvID: 1, ServerID: int64(i + 1), Rev: 1}
		}
		c.write(proto.ReactRead, proto.ReactReadMsg{Items: its})
		var e proto.ErrorMsg
		c.expect(proto.Error, &e)
		if e.Code != proto.CodeBadRequest {
			t.Fatalf("%d items: ERROR %+v, want bad_request", n, e)
		}
	}
	c.write(proto.Ping, struct{}{})
	c.expect(proto.Pong, &struct{}{})
}
