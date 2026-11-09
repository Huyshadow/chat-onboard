package tcp

import (
	"context"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestErrorForV1RewritesIdentityCodes (ZL-M9): DeskFlow (v1) knows "forbidden" as a final refusal and
// has nothing for user_disabled / device_revoked, so a v1 socket gets forbidden. Other codes, and the
// rest of the ERROR, pass through unchanged.
func TestErrorForV1RewritesIdentityCodes(t *testing.T) {
	for _, code := range []string{proto.CodeUserDisabled, proto.CodeDeviceRevoked} {
		got := errorForV1(proto.ErrorMsg{Code: code, Ref: "c-1"})
		if got.Code != proto.CodeForbidden || got.Ref != "c-1" {
			t.Errorf("%s -> %+v, want forbidden with ref c-1 kept", code, got)
		}
	}
	for code, want := range map[string]string{proto.CodeUnauthenticated: proto.CodeBadRequest,
		proto.CodeSessionRevoked: proto.CodeForbidden, proto.CodeTokenExpired: proto.CodeForbidden} {
		if got := errorForV1(proto.ErrorMsg{Code: code}); got.Code != want {
			t.Errorf("%s -> %q, want %q", code, got.Code, want)
		}
	}
	if got := errorForV1(proto.ErrorMsg{Code: proto.CodeNotAllowed}); got.Code != proto.CodeNotAllowed {
		t.Errorf("not_allowed -> %q, want unchanged", got.Code)
	}
}

// TestDisabledUserSeesFinalCodePerVersion: the rewrite is wired to the socket, not just a function.
// A disabled user's SEND over a v1 socket is answered forbidden, over a current socket user_disabled,
// both with the SEND's ref so the client can fail exactly that message.
func TestDisabledUserSeesFinalCodePerVersion(t *testing.T) {
	s := startStackFull(t)
	user := fmt.Sprintf("disabled-%d", time.Now().UnixNano()) // users are never truncated: a name of its own
	const conv = 9101                                         // conv 1 and 2 are the seed's
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, testenv.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		conn.Exec(context.Background(), `DELETE FROM conv_members WHERE conv_id = $1`, conv)
		conn.Close(context.Background())
	})
	// The members trigger registers the user, so the router's membership check passes.
	if _, err := conn.Exec(ctx, `INSERT INTO conv_members (conv_id, user_id) VALUES ($1, $2)`, conv, user); err != nil {
		t.Fatal(err)
	}
	if _, err := s.st.DisableUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		v    int
		want string
	}{{1, proto.CodeForbidden}, {proto.ProtocolVersion, proto.CodeUserDisabled}} {
		ref := fmt.Sprintf("c-v%d", c.v)
		cl := dialV(t, s.addr, user, "phone", c.v)
		cl.write(proto.Send, proto.SendMsg{ConvID: conv, ClientMsgID: ref, Body: "hi"})
		var e proto.ErrorMsg
		cl.expect(proto.Error, &e)
		if e.Code != c.want || e.Ref != ref {
			t.Errorf("v%d socket: error = %+v, want %s with ref %s", c.v, e, c.want, ref)
		}
	}
}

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
