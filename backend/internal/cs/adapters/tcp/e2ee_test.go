package tcp

import (
	"context"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestSealedPushedAsIs (ZL-M7): a sealed message reaches the other members' devices with its
// ciphertext byte for byte and no body. (The placeholder rewrite for v1/v2 sockets is gone with
// compat.go: the CS speaks only v5.)
func TestSealedPushedAsIs(t *testing.T) {
	s := startStackFull(t)
	if _, err := s.st.EnableE2EE(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	alice := dial(t, s.addr, "alice", "phone")
	bob := dial(t, s.addr, "bob", "pc")

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "s-1", Sealed: []byte("ciphertext")})
	alice.expect(proto.Ack, &proto.AckMsg{})
	got := bob.readUpdates(1, 3*time.Second)
	if len(got) != 1 || got[0].Message == nil || string(got[0].Message.Sealed) != "ciphertext" || got[0].Message.Body != "" {
		t.Fatalf("pushed = %+v, want the ciphertext and no body", got)
	}
}

// TestPlaintextIntoE2EEIsRefusedWithRef: typing plaintext into an encrypted conversation gets the
// core's bad_request with the message's own ref, which the client shows as "failed".
func TestPlaintextIntoE2EEIsRefusedWithRef(t *testing.T) {
	s := startStackFull(t)
	s.st.EnableE2EE(context.Background(), 1)
	bob := dial(t, s.addr, "bob", "pc")
	bob.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "p-1", Body: "hello"})
	var e proto.ErrorMsg
	bob.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest || e.Ref != "p-1" {
		t.Fatalf("plaintext into E2EE: %+v, want bad_request ref p-1", e)
	}
}
