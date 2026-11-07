package tcp

import (
	"net"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
)

// TestV1SeesRecallAsText (Review Focus #3): bob's client predates recall. He must see readable
// placeholders, on DELIVER and on SYNC, never an empty bubble; and he may not send a recall.
func TestV1SeesRecallAsText(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dialV(t, addr, "bob", "pc", 1)

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "c-1", Body: "secret"})
	alice.expect(proto.Ack, &proto.AckMsg{})
	bob.expect(proto.Deliver, &proto.Message{})

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "r-1", Kind: proto.KindRecall, RefSeq: 1})
	alice.expect(proto.Ack, &proto.AckMsg{})
	var ev proto.Message
	bob.expect(proto.Deliver, &ev)
	if ev.Body != "(message #1 recalled)" || ev.Kind != "" || ev.RefSeq != 0 {
		t.Fatalf("v1 DELIVER = %+v, want placeholder text, no kind", ev)
	}

	bob.write(proto.Sync, proto.SyncMsg{ConvID: 1})
	var page proto.SyncResultMsg
	bob.expect(proto.SyncResult, &page)
	if len(page.Messages) != 2 || page.Messages[0].Body != "(message recalled)" || page.Messages[0].Recalled ||
		page.Messages[1].Body != "(message #1 recalled)" || page.Messages[1].Kind != "" {
		t.Fatalf("v1 SYNC = %+v, want both placeholders and no v2 fields", page.Messages)
	}

	bob.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "r-2", Kind: proto.KindRecall, RefSeq: 1})
	var e proto.ErrorMsg
	bob.expect(proto.Error, &e)
	if e.Code != proto.CodeBadRequest || e.Ref != "r-2" {
		t.Fatalf("v1 recall: %+v, want bad_request ref r-2", e)
	}
}

// TestHelloVersionRange: versions outside [MinProtocolVersion, ProtocolVersion] are refused.
func TestHelloVersionRange(t *testing.T) {
	addr := startStack(t)
	for _, v := range []int{0, proto.ProtocolVersion + 1} {
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		proto.WriteFrame(conn, proto.Hello, proto.HelloMsg{V: v, User: "alice", Device: "phone"})
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		typ, _, err := proto.ReadFrame(conn)
		conn.Close()
		if err != nil || typ != proto.Error {
			t.Errorf("v=%d: got %v err %v, want ERROR", v, typ, err)
		}
	}
}

// TestReceiptOverSocket: bob's DELIVERED becomes a RECEIPT on alice's socket. A v1 socket of
// alice's gets nothing (it couldn't parse frame 15).
func TestReceiptOverSocket(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	aliceOld := dialV(t, addr, "alice", "tablet", 1)
	bob := dial(t, addr, "bob", "pc")

	alice.write(proto.Send, proto.SendMsg{ConvID: 1, ClientMsgID: "c-1", Body: "hi"})
	alice.expect(proto.Ack, &proto.AckMsg{})
	bob.expect(proto.Deliver, &proto.Message{})
	aliceOld.expect(proto.Deliver, &proto.Message{})

	bob.write(proto.Delivered, proto.DeliveredMsg{ConvID: 1, UpToSeq: 1})
	var rc proto.ReceiptMsg
	alice.expect(proto.Receipt, &rc)
	if rc != (proto.ReceiptMsg{ConvID: 1, User: "bob", DeliveredSeq: 1}) {
		t.Fatalf("receipt = %+v", rc)
	}
	aliceOld.none(500 * time.Millisecond)
}
