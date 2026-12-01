package tcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	"github.com/huydang/backend/internal/cs/adapters/corehttp"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// items builds n text items with ids prefix-0..prefix-(n-1).
func items(prefix string, n int) []proto.SendItem {
	out := make([]proto.SendItem, n)
	for i := range out {
		out[i] = proto.SendItem{ClientMsgID: fmt.Sprintf("%s-%d", prefix, i), Body: "x"}
	}
	return out
}

// stubCore is a core that answers every /send_batch ok and counts the batches it saw.
func stubCore(t *testing.T, batches *atomic.Int64) *httptest.Server {
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/send_batch" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		batches.Add(1)
		var in proto.SendBatchMsg
		json.NewDecoder(r.Body).Decode(&in)
		out := proto.AckBatchMsg{ConvID: in.ConvID}
		for i, it := range in.Items {
			out.Items = append(out.Items, proto.AckItem{ClientMsgID: it.ClientMsgID, Status: proto.AckOK, ServerID: int64(i + 1)})
		}
		json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(core.Close)
	return core
}

// startStubCS runs a CS in front of core with tweak applied, and returns its address.
func startStubCS(t *testing.T, core string, tweak func(*Config)) string {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{Node: "cs-1", MediaURL: "http://media.test", Presence: fakePresence{}, Subscriber: fakeSubscriber{},
		Core: corehttp.New(corehttp.Config{Cores: []string{core}})}
	tweak(&cfg)
	go New(cfg).Serve(ctx, ln)
	return ln.Addr().String()
}

// sendBatch writes one SEND_BATCH and reads its ACK_BATCH.
func (c *client) sendBatch(conv int64, its []proto.SendItem) proto.AckBatchMsg {
	c.t.Helper()
	c.write(proto.SendBatch, proto.SendBatchMsg{ConvID: conv, Items: its})
	var a proto.AckBatchMsg
	c.expect(proto.AckBatch, &a)
	return a
}

// TestSendBatchRateLimitedWhole (spec §6.1, Ruling R4): the device bucket counts messages, not
// frames. With a burst of 40, 35 messages pass in three batches; a batch of 12 after them does not
// fit and is answered whole with ACK_BATCH rate_limited and a retry_after, and never reaches the
// core.
func TestSendBatchRateLimitedWhole(t *testing.T) {
	var batches atomic.Int64
	core := stubCore(t, &batches)
	addr := startStubCS(t, core.URL, func(c *Config) { c.SendRate, c.SendBurst = 0.01, 40 })
	c := dial(t, addr, "alice", "phone")
	for i, n := range []int{12, 12, 11} {
		if a := c.sendBatch(1, items(fmt.Sprint("b", i), n)); a.Status != "" || len(a.Items) != n {
			t.Fatalf("batch %d: %+v, want %d verdicts", i, a, n)
		}
	}
	a := c.sendBatch(1, items("over", 12))
	if a.Status != proto.BatchRateLimit || a.RetryAfterMs < 1 || len(a.Items) != 0 || a.ConvID != 1 {
		t.Fatalf("4th batch: %+v, want rate_limited for conv 1 with retry_after_ms >= 1", a)
	}
	if n := batches.Load(); n != 3 {
		t.Fatalf("core saw %d batches, want 3: a limited batch must not reach the core", n)
	}
}

// TestAccountLimitAcrossDevices (Ruling R4): two devices of one user share the account's window
// (60 messages a second, in Redis), so the phone and the laptop together get 60, not 60 each.
// Another user is not affected.
func TestAccountLimitAcrossDevices(t *testing.T) {
	var batches atomic.Int64
	core := stubCore(t, &batches)
	rdb := testenv.Redis(t)
	addr := startStubCS(t, core.URL, func(c *Config) {
		c.SendRate, c.SendBurst = 1000, 1000 // the device buckets never bind here
		c.Accounts = csredis.NewSendLimiter(rdb, 60, 10*time.Second)
	})
	phone, laptop := dial(t, addr, "alice", "phone"), dial(t, addr, "alice", "laptop")
	for i := range 5 {
		dev := phone
		if i%2 == 1 {
			dev = laptop
		}
		if a := dev.sendBatch(1, items(fmt.Sprint("a", i), 12)); a.Status != "" {
			t.Fatalf("batch %d (60 in all): %+v, want verdicts", i, a)
		}
	}
	if a := laptop.sendBatch(1, items("over", 1)); a.Status != proto.BatchRateLimit || a.RetryAfterMs < 1 {
		t.Fatalf("61st message of alice: %+v, want rate_limited", a)
	}
	bob := dial(t, addr, "bob", "pc")
	if a := bob.sendBatch(1, items("bob", 12)); a.Status != "" {
		t.Fatalf("bob: %+v, want verdicts (his own window)", a)
	}
}

// TestOldSendFrameRejected (v6, no compat): SEND and ACK are reserved numbers; a client that sends
// one gets ERROR bad_request, nothing reaches the core, and the socket stays usable.
func TestOldSendFrameRejected(t *testing.T) {
	var batches atomic.Int64
	core := stubCore(t, &batches)
	c := dial(t, startStubCS(t, core.URL, func(*Config) {}), "alice", "phone")
	for _, typ := range []proto.Type{proto.Send, proto.Ack} {
		c.write(typ, map[string]any{"conv_id": 1, "client_msg_id": "old", "body": "x"})
		var e proto.ErrorMsg
		c.expect(proto.Error, &e)
		if e.Code != proto.CodeBadRequest || e.Ref != "" {
			t.Fatalf("%v answered %+v, want bad_request", typ, e)
		}
	}
	c.write(proto.Ping, struct{}{})
	c.expect(proto.Pong, &struct{}{})
	if batches.Load() != 0 {
		t.Fatal("an old SEND reached the core")
	}
}

// TestAckBatchOrderedBeforeLaterPush (spec §10 F1, the v1/1 ACK rule kept for ACK_BATCH): a push at
// 17 waits for 15 and 16; my ACK_BATCH carries 15 and 16 and releases it. The ACK_BATCH must reach
// the client before the MSG_BATCH it released, every time.
func TestAckBatchOrderedBeforeLaterPush(t *testing.T) {
	for i := range 20 {
		sess, c := pipeSession(t, 14)
		go sess.writeLoop()
		sess.push(upd(17))
		time.Sleep(10 * time.Millisecond) // the writer has looked at the queue and is holding 17
		sess.enqueueAckBatch(proto.AckBatchMsg{ConvID: 1, Items: []proto.AckItem{
			{ClientMsgID: "c-15", Status: proto.AckOK, Pts: 15, PtsCount: 1},
			{ClientMsgID: "c-x", Status: proto.AckRejected, Code: proto.CodeIDReused},
			{ClientMsgID: "c-16", Status: proto.AckDup, Pts: 16, PtsCount: 1},
		}})
		typ, body, ok := readFrame(t, c, time.Second)
		if !ok || typ != proto.AckBatch {
			t.Fatalf("round %d: first frame %v %s, want the ACK_BATCH", i, typ, body)
		}
		if got := batchPts(t, c, time.Second); !equalPts(got, []int64{17}) {
			t.Fatalf("round %d: then %v, want [17]", i, got)
		}
		sess.close()
	}
}
