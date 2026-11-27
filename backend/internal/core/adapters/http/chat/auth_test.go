package chat_test

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/huydang/backend/cmd/chat/corewire"
	httpchat "github.com/huydang/backend/internal/core/adapters/http/chat"
	"github.com/huydang/backend/internal/domain/conversation"
	"net/http"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/platform/auth"
)

var testSecret = []byte("router-test-secret-router-test-s")

// postSigned is post with the CS's signature on the identity headers.
func postSigned(t *testing.T, base, path, user, device string, in any) int {
	t.Helper()
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest(http.MethodPost, base+path, bytes.NewReader(body))
	req.Header.Set(httpchat.HeaderUser, user)
	req.Header.Set(httpchat.HeaderDevice, device)
	auth.SignRequest(testSecret, req, time.Now())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

// TestCoreRefusesUnsignedIdentity (ZL-M7 A9, handbook ch16 STRIDE "spoofing"): with an auth
// secret the core no longer believes X-Chat-User from whoever reaches its port. An unsigned call
// gets 401 and an existing code (forbidden), so nothing new can reach a v1 socket; a call the CS
// signed works as before, on every endpoint.
func TestCoreRefusesUnsignedIdentity(t *testing.T) {
	e := newEnv(t)
	srv, _, _ := e.startCoreConf(t, "core-1", func(c *corewire.Config) { c.AuthSecret = testSecret })
	send := proto.SendBatchMsg{ConvID: 1, Items: []proto.SendItem{{ClientMsgID: "u-1", Body: "hi"}}}
	if code := post(t, srv.URL, "/send_batch", "alice", "phone", send, nil); code != http.StatusUnauthorized {
		t.Fatalf("unsigned send = %d, want 401", code)
	}
	if code := post(t, srv.URL, "/read", "alice", "phone", proto.ReadMsg{ConvID: 1}, nil); code != http.StatusUnauthorized {
		t.Fatalf("unsigned read = %d, want 401", code)
	}
	if code := post(t, srv.URL, "/hello", "alice", "phone", struct{}{}, nil); code != http.StatusUnauthorized {
		t.Fatalf("unsigned hello = %d, want 401", code)
	}
	if code := postSigned(t, srv.URL, "/send_batch", "alice", "phone", send); code != http.StatusOK {
		t.Fatalf("signed send = %d, want 200", code)
	}
}

// TestForwardIsResigned: the core that receives a SEND for a partition it doesn't own forwards
// it to the owner, which checks the signature too. The forwarder must sign with its own clock
// and the forward path, or every forwarded SEND would bounce once auth is on.
func TestForwardIsResigned(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	on := func(c *corewire.Config) { c.AuthSecret = testSecret }
	_, leases1, _ := e.startCoreConf(t, "core-1", on)
	srv2, leases2, _ := e.startCoreConf(t, "core-2", on)
	leases1.Tick(ctx)
	leases2.Tick(ctx)
	if code := postSigned(t, srv2.URL, "/send_batch", "alice", "phone", proto.SendBatchMsg{ConvID: 1, Items: []proto.SendItem{{ClientMsgID: "f-1", Body: "hi"}}}); code != http.StatusOK {
		t.Fatalf("forwarded signed send = %d, want 200", code)
	}
	if _, owns := leases2.Epoch(conversation.PartitionOf(1)); owns {
		t.Fatal("core-2 owns conv 1's partition: nothing was forwarded, the test proves nothing")
	}
}
