package chat_test

import (
	"bytes"
	"context"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"net/http"
	"testing"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestE2EEConversationTakesOnlySealed (ZL-M7 E3): once a conversation is end-to-end encrypted,
// a plaintext SEND into it is refused with bad_request carrying its client_msg_id (an existing
// code, and a SEND failure is the one case where ERROR.ref is allowed), so an old or buggy
// client can't leak plaintext into a conversation its members believe is private. A sealed SEND
// is sequenced like any other, and SYNC returns the ciphertext untouched with an empty body.
func TestE2EEConversationTakesOnlySealed(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	srv, _ := e.startCore(t, "core-1")
	if _, err := e.st.EnableE2EE(ctx, 1); err != nil {
		t.Fatal(err)
	}
	code, er := postErr(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "p-1", Body: "plaintext!"})
	if code != http.StatusBadRequest || er.Code != proto.CodeBadRequest || er.Ref != "p-1" {
		t.Fatalf("plaintext into an E2EE conv = %d %+v, want 400 bad_request ref p-1", code, er)
	}
	sealed := []byte("\x00opaque-ciphertext\xff")
	var ack proto.AckMsg
	if code := post(t, srv.URL, "/send", "alice", "phone", proto.SendMsg{ConvID: 1, ClientMsgID: "s-1", Sealed: sealed}, &ack); code != http.StatusOK || ack.ServerID != 1 {
		t.Fatalf("sealed send = %d %+v", code, ack)
	}
	var page proto.SyncResultMsg
	post(t, srv.URL, "/sync", "bob", "pc", proto.SyncMsg{ConvID: 1}, &page)
	if len(page.Messages) != 1 || !bytes.Equal(page.Messages[0].Sealed, sealed) || page.Messages[0].Body != "" {
		t.Fatalf("sync = %+v, want the ciphertext back byte for byte", page.Messages)
	}
}

// TestSealedShape: sealed content is content, so it obeys the same rules as a body: not both at
// once, not on a recall, and bounded in size.
func TestSealedShape(t *testing.T) {
	big := make([]byte, httpchat.MaxSealed+1)
	for name, in := range map[string]proto.SendMsg{
		"body and sealed":  {ConvID: 1, ClientMsgID: "a", Body: "x", Sealed: []byte("y")},
		"sealed recall":    {ConvID: 1, ClientMsgID: "b", Kind: proto.KindRecall, RefSeq: 1, Sealed: []byte("y")},
		"oversized sealed": {ConvID: 1, ClientMsgID: "c", Sealed: big},
	} {
		if httpchat.ValidSend(in) {
			t.Errorf("%s: accepted", name)
		}
	}
	if !httpchat.ValidSend(proto.SendMsg{ConvID: 1, ClientMsgID: "d", Sealed: []byte("y")}) {
		t.Error("a sealed-only message was refused")
	}
}
