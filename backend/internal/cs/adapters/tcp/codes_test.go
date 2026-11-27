package tcp

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/testenv"
	"github.com/jackc/pgx/v5"
)

// TestDisabledUserSeesFinalCode: a disabled user's SEND is answered user_disabled with the SEND's
// ref, so the client can fail exactly that message. (v5 speaks one version: the v1 rewrite to
// forbidden is gone with compat.go.)
func TestDisabledUserSeesFinalCode(t *testing.T) {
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
	cl := dial(t, s.addr, user, "phone")
	if e := cl.sendOne(conv, proto.SendItem{ClientMsgID: "c-1", Body: "hi"}); e.Status != proto.AckRejected || e.Code != proto.CodeUserDisabled || e.ClientMsgID != "c-1" {
		t.Errorf("error = %+v, want user_disabled with ref c-1", e)
	}
}

// TestReceiptOverSocket: bob's DELIVERED becomes a RECEIPT on alice's socket, and is never dropped
// by the push queue (it is a control frame).
func TestReceiptOverSocket(t *testing.T) {
	addr := startStack(t)
	alice := dial(t, addr, "alice", "phone")
	bob := dial(t, addr, "bob", "pc")

	alice.sendOne(1, proto.SendItem{ClientMsgID: "c-1", Body: "hi"})
	if got := bob.readUpdates(1, 3*time.Second); len(got) != 1 {
		t.Fatalf("bob got %+v, want the message", got)
	}

	bob.write(proto.Delivered, proto.DeliveredMsg{Items: []proto.DeliveredItem{{ConvID: 1, UpTo: 1}}})
	var rc proto.ReceiptMsg
	alice.expect(proto.Receipt, &rc)
	if rc != (proto.ReceiptMsg{ConvID: 1, User: "bob", DeliveredID: 1}) {
		t.Fatalf("receipt = %+v", rc)
	}
}
