package tcp

import (
	"context"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestPreV3SeesSealedAsPlaceholder (ZL-M7 E4): DeskFlow (v1) and v2 clients can't decrypt. For
// a sealed message they must still get a message AT THAT SEQ, with readable placeholder text and
// no sealed field. Omitting it instead would leave a hole in the conversation, and the client's
// gap detection would SYNC forever trying to fill it. On DELIVER and on SYNC alike.
func TestPreV3SeesSealedAsPlaceholder(t *testing.T) {
	s := startStackFull(t)
	if _, err := s.st.EnableE2EE(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	alice := dial(t, s.addr, "alice", "phone")
	bob := dialV(t, s.addr, "bob", "pc", 1)
	bobTablet := dialV(t, s.addr, "bob", "tablet", 2)

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "s-1", Sealed: []byte("ciphertext")})
	alice.expect(proto.Ack, &proto.AckMsg{})
	for _, c := range []*client{bob, bobTablet} {
		var m proto.Message
		c.expect(proto.Deliver, &m)
		if m.ServerID != 1 || m.Body != proto.SealedPlaceholder || len(m.Sealed) != 0 {
			t.Fatalf("pre-v3 DELIVER = %+v, want seq 1 with the placeholder and no sealed bytes", m)
		}
	}
	bob.write(proto.Sync, proto.SyncMsg{ConvID: 1})
	var page proto.SyncResultMsg
	bob.expect(proto.SyncResult, &page)
	if len(page.Messages) != 1 || page.Messages[0].Body != proto.SealedPlaceholder || len(page.Messages[0].Sealed) != 0 {
		t.Fatalf("v1 SYNC = %+v", page.Messages)
	}
	var full proto.Message
	alice.write(proto.Sync, proto.SyncMsg{ConvID: 1})
	var mine proto.SyncResultMsg
	alice.expect(proto.SyncResult, &mine)
	full = mine.Messages[0]
	if string(full.Sealed) != "ciphertext" {
		t.Fatalf("v3 SYNC lost the ciphertext: %+v", full)
	}
}

// TestPreV3CannotSendSealed: a v1/v2 socket that sends a sealed field gets bad_request with its
// ref (a SEND failure, the only ERROR that may carry one), before any core call.
func TestPreV3CannotSendSealed(t *testing.T) {
	s := startStackFull(t)
	bob := dialV(t, s.addr, "bob", "pc", 2)
	bob.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "x-1", Sealed: []byte("c")})
	var e proto.ErrorMsg
	bob.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest || e.Ref != "x-1" {
		t.Fatalf("pre-v3 sealed send: %+v, want bad_request ref x-1", e)
	}
}

// TestV1PlaintextIntoE2EEIsRefusedWithRef: DeskFlow typing into an encrypted conversation gets
// the core's bad_request with the message's own ref, which it already shows as "failed". No new
// code, no ref-less ERROR (DeskFlow would read that as "catch-up failed").
func TestV1PlaintextIntoE2EEIsRefusedWithRef(t *testing.T) {
	s := startStackFull(t)
	s.st.EnableE2EE(context.Background(), 1)
	bob := dialV(t, s.addr, "bob", "pc", 1)
	bob.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "p-1", Body: "hello"})
	var e proto.ErrorMsg
	bob.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest || e.Ref != "p-1" {
		t.Fatalf("v1 plaintext into E2EE: %+v, want bad_request ref p-1", e)
	}
}
