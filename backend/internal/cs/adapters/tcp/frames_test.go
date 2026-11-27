package tcp

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	appreaction "github.com/huydang/backend/internal/core/application/reaction"
)

// startFrameStack runs a core whose react store is in memory, with alice and bob members of
// conversation 1 and messages 1 and 2 in it.
func startFrameStack(t *testing.T) stack {
	t.Helper()
	m := appreaction.NewMemoryStore(map[string]string{appreaction.ReactLike: "like", appreaction.ReactHeart: "heart"})
	m.AddMember(1, "alice")
	m.AddMember(1, "bob")
	m.AddMessage(1, 1)
	m.AddMessage(1, 2)
	return startStackCore(t, func(*Config) {}, func(c *corewire.Config) { c.Frames = m })
}

// raw reads the next frame and returns its type and payload.
func (c *client) raw() (proto.Type, []byte) {
	c.t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	typ, body, err := proto.ReadFrame(c.conn)
	if err != nil {
		c.t.Fatal(err)
	}
	return typ, body
}

// expectPast reads frames up to the next one of type want, skipping live EVENTs: a member's
// socket gets one for every react change in the conversation, its own included.
func (c *client) expectPast(want proto.Type, out any) {
	c.t.Helper()
	for {
		typ, body := c.raw()
		if typ == proto.Event && want != proto.Event {
			continue
		}
		if typ != want {
			c.t.Fatalf("got %v %s, want %v", typ, body, want)
		}
		json.Unmarshal(body, out)
		return
	}
}

func TestReactOpRoundTrip(t *testing.T) {
	st := startFrameStack(t)
	alice := dial(t, st.addr, "alice", "phone")
	bob := dial(t, st.addr, "bob", "laptop")

	alice.write(proto.ReactAdd, proto.ReactOpMsg{OpID: "a1", ConvID: 1, MessageSeq: 1, ReactID: appreaction.ReactLike, Delta: 2})
	var ack proto.ReactAckMsg
	alice.expectPast(proto.ReactAck, &ack)
	if ack.OpID != "a1" || ack.Outcome != proto.ReactApplied || ack.EventSeq != 3 || ack.Revision != 1 || ack.Count != 2 ||
		ack.ReactKey == nil || *ack.ReactKey != "like" {
		t.Fatalf("REACT_ACK = %+v", ack)
	}

	// Nobody blocks anybody: bob adds to the same message, and clearing his own touches only his.
	bob.write(proto.ReactAdd, proto.ReactOpMsg{OpID: "b1", ConvID: 1, MessageSeq: 1, ReactID: appreaction.ReactLike, Delta: 1})
	var bobAck proto.ReactAckMsg
	bob.expectPast(proto.ReactAck, &bobAck)
	if bobAck.Count != 1 || bobAck.Revision != 2 {
		t.Fatalf("bob's REACT_ACK = %+v", bobAck)
	}
	bob.write(proto.ReactClear, proto.ReactOpMsg{OpID: "b2", ConvID: 1, MessageSeq: 1})
	var cleared proto.ReactAckMsg
	bob.expectPast(proto.ReactAck, &cleared)
	if cleared.Outcome != proto.ReactApplied || cleared.ReactKey != nil || cleared.Count != 0 || cleared.Revision != 3 {
		t.Fatalf("clear REACT_ACK = %+v", cleared)
	}

	// A resend gets the first answer.
	alice.write(proto.ReactAdd, proto.ReactOpMsg{OpID: "a1", ConvID: 1, MessageSeq: 1, ReactID: appreaction.ReactLike, Delta: 2})
	var again proto.ReactAckMsg
	alice.expectPast(proto.ReactAck, &again)
	if again.Outcome != ack.Outcome || again.EventSeq != ack.EventSeq || again.Revision != ack.Revision || again.Count != ack.Count {
		t.Fatalf("resend answered %+v, want %+v", again, ack)
	}

	// A refusal carries no reaction data.
	alice.write(proto.ReactAdd, proto.ReactOpMsg{OpID: "a3", ConvID: 1, MessageSeq: 9, ReactID: appreaction.ReactLike, Delta: 1})
	var rej proto.ReactRejectMsg
	alice.expectPast(proto.ReactReject, &rej)
	if rej.OpID != "a3" || rej.Code != proto.ReactUnknownMessage {
		t.Fatalf("REACT_REJECT = %+v", rej)
	}

	bob.write(proto.EventSync, proto.EventSyncMsg{ConvID: 1, AfterEventSeq: 1})
	var page proto.EventSyncResultMsg
	bob.expectPast(proto.EventSyncResult, &page)
	if page.ConvID != 1 || page.HighWater != 5 || page.HasMore || len(page.Events) != 4 ||
		page.Events[0].Kind != proto.EventMessageCreated || page.Events[1].Kind != proto.EventReactionAdded ||
		page.Events[1].ActorUser != "alice" || page.Events[1].OpID != "a1" || page.Events[1].Count != 2 ||
		page.Events[3].Kind != proto.EventReactionsCleared || page.Events[3].ActorUser != "bob" {
		t.Fatalf("EVENT_SYNC_RESULT = %+v", page)
	}

	// A malformed op is a bad request, answered on the op so the client can drop it.
	alice.write(proto.ReactAdd, proto.ReactOpMsg{OpID: "a2", ConvID: 1, MessageSeq: 1, ReactID: appreaction.ReactLike})
	var bad proto.ErrorMsg
	alice.expectPast(proto.Error, &bad)
	if bad.Code != proto.CodeBadRequest || bad.Ref != "a2" {
		t.Fatalf("malformed op: %+v", bad)
	}

	// Not a member: event catch-up is refused for that conversation.
	mallory := dial(t, st.addr, "mallory", "x")
	mallory.write(proto.EventSync, proto.EventSyncMsg{ConvID: 1})
	var no proto.ErrorMsg
	mallory.expectPast(proto.Error, &no)
	if no.Code != proto.CodeForbidden || no.ConvID != 1 {
		t.Fatalf("non-member EVENT_SYNC: %+v", no)
	}
}

// TestReactsCatalogue: a socket gets the published catalogue.
func TestReactsCatalogue(t *testing.T) {
	st := startFrameStack(t)
	alice := dial(t, st.addr, "alice", "phone")
	alice.write(proto.Reacts, struct{}{})
	var res proto.ReactsResultMsg
	alice.expect(proto.ReactsResult, &res)
	if len(res.Reacts) != 2 || res.Reacts[0].ReactID != appreaction.ReactLike || res.Reacts[0].ReactKey != "like" ||
		res.Reacts[1].ReactKey != "heart" || res.Reacts[0].StaticPath == "" || len(res.Reacts[0].SHA256) != 64 {
		t.Fatalf("REACTS_RESULT = %+v", res)
	}
}

// TestEventSeqOnAckAndPush: the ACK and the pushed message carry event_seq (a client's event
// cursor passes messages by it).
func TestEventSeqOnAckAndPush(t *testing.T) {
	st := startStack(t)
	alice := dial(t, st, "alice", "phone")
	bob := dial(t, st, "bob", "laptop")

	alice.write(proto.SendBatch, proto.SendBatchMsg{ConvID: 1, Items: []proto.SendItem{{ClientMsgID: "c-1", Body: "hi"}}})
	typ, body := alice.raw()
	var ack proto.AckBatchMsg
	if typ != proto.AckBatch || json.Unmarshal(body, &ack) != nil || len(ack.Items) != 1 || ack.Items[0].EventSeq != 1 {
		t.Fatalf("ACK = %v %s, want event_seq 1", typ, body)
	}
	got := bob.readUpdates(1, 3*time.Second)
	if len(got) != 1 || got[0].Message == nil || got[0].Message.EventSeq != 1 {
		t.Fatalf("pushed = %+v, want event_seq 1", got)
	}
}

// TestReactEventFansOutLive: on the real (Postgres) store, a committed react op reaches every
// member's device as an EVENT right after the ACK, the device that made the change included (its
// event cursor passes the op by the event, never by the ACK).
func TestReactEventFansOutLive(t *testing.T) {
	s := startStackFull(t)
	st := s.addr
	alice := dial(t, st, "alice", "phone")
	bob := dial(t, st, "bob", "laptop")

	ack := alice.sendOne(1, proto.SendItem{ClientMsgID: "c-1", Body: "hi"})
	if got := bob.readUpdates(1, 3*time.Second); len(got) != 1 {
		t.Fatalf("bob got %+v, want the message", got)
	}

	alice.write(proto.ReactAdd, proto.ReactOpMsg{OpID: "a1", ConvID: 1, MessageSeq: ack.ServerID,
		ReactID: appreaction.ReactLike, Delta: 3})
	var fack proto.ReactAckMsg
	alice.expect(proto.ReactAck, &fack)
	if fack.Outcome != proto.ReactApplied || fack.EventSeq != ack.EventSeq+1 || fack.Count != 3 {
		t.Fatalf("REACT_ACK = %+v, want APPLIED count 3 at event %d", fack, ack.EventSeq+1)
	}
	var ev proto.EventMsg
	bob.expect(proto.Event, &ev)
	if ev.EventSeq != fack.EventSeq || ev.Kind != proto.EventReactionAdded || ev.Revision != 1 || ev.Count != 3 ||
		ev.ReactKey == nil || *ev.ReactKey != "like" || ev.ActorUser != "alice" {
		t.Fatalf("EVENT = %+v", ev)
	}
	var own proto.EventMsg
	alice.expect(proto.Event, &own)
	if own.EventSeq != fack.EventSeq || own.OpID != "a1" {
		t.Fatalf("own EVENT = %+v, want the op's event", own)
	}

	// History tells a device that missed the event every member's counts on the message.
	page := s.history(t, "bob", 1)
	if len(page.Messages) != 1 || len(page.Messages[0].Reactions) != 1 || page.Messages[0].Reactions[0] != (proto.MessageReactMsg{User: "alice", ReactKey: "like", Count: 3}) ||
		page.Messages[0].ReactionRevision != 1 || page.Messages[0].EventSeq != ack.EventSeq {
		t.Fatalf("history message = %+v", page.Messages)
	}
}
