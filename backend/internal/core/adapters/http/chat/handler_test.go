package chat_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/huydang/backend/cmd/chat/corewire"
	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/core/adapters/postgres"
	appfanout "github.com/huydang/backend/internal/core/application/fanout"
	"github.com/huydang/backend/internal/platform/auth"
	"github.com/huydang/backend/internal/platform/snowflake"
	"github.com/huydang/backend/internal/testenv"
)

// core is one wired core on the test database and Redis, its fan-out worker running.
type core struct {
	url    string
	secret []byte
}

func startCore(t *testing.T, secret []byte) core {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	st, err := postgres.Open(ctx, testenv.PGURL(t))
	if err != nil {
		t.Fatal(err)
	}
	ids, _ := snowflake.New(1, time.Now)
	c := corewire.New(corewire.Config{Node: "core-t", IDs: ids, Store: st, Redis: testenv.Redis(t),
		Fanout: appfanout.Config{Poll: 20 * time.Millisecond}, AuthSecret: secret})
	done := make(chan struct{})
	go func() { defer close(done); c.Run(ctx) }()
	srv := httptest.NewServer(c.Handler())
	t.Cleanup(func() { srv.Close(); cancel(); <-done; c.Wait(); st.Close() })
	return core{url: srv.URL, secret: secret}
}

// call sends one request as user/device and decodes a JSON answer into out (when given).
func (c core) call(t *testing.T, user, device, method, path string, in, out any) int {
	t.Helper()
	var body io.Reader
	if in != nil {
		b, _ := json.Marshal(in)
		body = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, c.url+path, body)
	if user != "" {
		req.Header.Set(proto.HeaderUser, user)
		req.Header.Set(proto.HeaderDevice, device)
	}
	if c.secret != nil {
		auth.SignRequest(c.secret, req, time.Now())
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if out != nil && resp.StatusCode < 300 {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}
	return resp.StatusCode
}

func batch(conv int64, ids ...string) proto.SendBatchMsg {
	b := proto.SendBatchMsg{ConvID: conv}
	for _, id := range ids {
		b.Msgs = append(b.Msgs, proto.OutgoingMsg{ClientMsgID: id, Body: "hi " + id})
	}
	return b
}

// TestSendBatchThenPull: alice's batch commits with increasing server_ids; bob's device registers,
// and after the worker ran, bob PULLs both messages in order with action_ids 1, 2.
func TestSendBatchThenPull(t *testing.T) {
	c := startCore(t, nil)
	var head proto.RegisterDeviceResult
	if code := c.call(t, "bob", "h-pc", http.MethodPost, "/register_device", nil, &head); code != 200 || head.LastActionID != 0 {
		t.Fatalf("register = %d %+v", code, head)
	}
	var ack proto.AckBatchMsg
	if code := c.call(t, "alice", "phone", http.MethodPost, "/send_batch", batch(1, "h-1", "h-2"), &ack); code != 200 {
		t.Fatalf("send_batch = %d", code)
	}
	if len(ack.Results) != 2 || ack.Results[0].Status != proto.StatusOK || ack.Results[1].ServerID <= ack.Results[0].ServerID {
		t.Fatalf("ack = %+v, want two OK with increasing server_ids", ack)
	}
	var page proto.PullResultMsg
	testenv.Eventually(t, 3*time.Second, "bob's queue to have both messages", func() bool {
		page = proto.PullResultMsg{}
		c.call(t, "bob", "h-pc", http.MethodGet, "/pull?from_action_id=0", nil, &page)
		return len(page.Entries) == 2
	})
	if page.Entries[0].ActionID != 1 || page.Entries[0].Msg.ClientMsgID != "h-1" || page.Entries[1].ServerID != ack.Results[1].ServerID || page.LastActionID != 2 {
		t.Fatalf("pull = %+v", page)
	}
	var again proto.AckBatchMsg
	c.call(t, "alice", "phone", http.MethodPost, "/send_batch", batch(1, "h-1"), &again)
	if again.Results[0].Status != proto.StatusDup || again.Results[0].ServerID != ack.Results[0].ServerID {
		t.Fatalf("resend = %+v, want DUP with the first server_id", again)
	}
	var miss proto.PushMissMsg
	if code := c.call(t, "bob", "h-pc", http.MethodPost, "/verify", proto.VerifyMsg{Ranges: [][2]int64{{2, 2}}}, &miss); code != 200 || len(miss.Entries) != 1 || miss.Entries[0].ActionID != 2 {
		t.Fatalf("verify = %d %+v", code, miss)
	}
	var hist proto.SyncBatchResultMsg
	if code := c.call(t, "bob", "h-pc", http.MethodPost, "/sync_batch", proto.SyncBatchMsg{ConvID: 1}, &hist); code != 200 || len(hist.Messages) < 2 || hist.Messages[0].ServerID != ack.Results[1].ServerID {
		t.Fatalf("sync_batch = %d %+v, want newest first", code, hist)
	}
}

// TestRefusals: shapes the core refuses before any use case runs, and the codes they get.
func TestRefusals(t *testing.T) {
	c := startCore(t, nil)
	ids := make([]string, 13)
	for i := range ids {
		ids[i] = fmt.Sprint("r-", i)
	}
	for _, tc := range []struct {
		name, user, method, path string
		in                       any
		want                     int
	}{
		{"13 messages", "alice", http.MethodPost, "/send_batch", batch(1, ids...), 400},
		{"empty batch", "alice", http.MethodPost, "/send_batch", batch(1), 400},
		{"no identity", "", http.MethodGet, "/pull?from_action_id=0", nil, 400},
		{"pull without from", "bob", http.MethodGet, "/pull", nil, 400},
		{"verify 500 ids", "bob", http.MethodPost, "/verify", proto.VerifyMsg{Ranges: [][2]int64{{1, 500}}}, 400},
		{"history of someone else's chat", "carol", http.MethodPost, "/sync_batch", proto.SyncBatchMsg{ConvID: 1}, 403},
		{"read with a negative id", "bob", http.MethodPost, "/read", proto.ReadMsg{ConvID: 1, UpToID: -1}, 400},
	} {
		if got := c.call(t, tc.user, "pc", tc.method, tc.path, tc.in, nil); got != tc.want {
			t.Errorf("%s: status %d, want %d", tc.name, got, tc.want)
		}
	}
	var ack proto.AckBatchMsg
	c.call(t, "carol", "pc", http.MethodPost, "/send_batch", batch(1, "x"), &ack)
	if ack.Results[0].Status != proto.StatusRejected || ack.Results[0].Code != "forbidden" {
		t.Fatalf("carol's send to conv 1 = %+v, want REJECTED forbidden", ack)
	}
}

// TestUnsignedCallRefused (ZL-M7 A9): with a secret set, a call whose identity headers the CS did
// not sign is 401 before any handler reads them; a signed one passes.
func TestUnsignedCallRefused(t *testing.T) {
	signed := startCore(t, []byte("0123456789abcdef0123456789abcdef"))
	unsigned := core{url: signed.url}
	if got := unsigned.call(t, "alice", "phone", http.MethodPost, "/inbox", nil, nil); got != http.StatusUnauthorized {
		t.Fatalf("unsigned call = %d, want 401", got)
	}
	if got := signed.call(t, "alice", "phone", http.MethodPost, "/inbox", nil, nil); got != http.StatusOK {
		t.Fatalf("signed call = %d, want 200", got)
	}
}

// TestDeliveredBatchSkipsForeignChats: DELIVERED_BATCH moves every chat the caller is in; a chat
// it is not in is skipped, not an error for the others.
func TestDeliveredBatchSkipsForeignChats(t *testing.T) {
	c := startCore(t, nil)
	var ack proto.AckBatchMsg
	c.call(t, "alice", "phone", http.MethodPost, "/send_batch", batch(1, "d-1"), &ack)
	in := proto.DeliveredBatchMsg{Items: []proto.ReadMsg{{ConvID: 1, UpToID: ack.Results[0].ServerID}, {ConvID: 999, UpToID: 5}}}
	if got := c.call(t, "bob", "pc", http.MethodPost, "/delivered_batch", in, nil); got != http.StatusNoContent {
		t.Fatalf("delivered_batch = %d, want 204", got)
	}
}
