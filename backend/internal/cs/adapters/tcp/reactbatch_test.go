package tcp

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/testenv"
)

// reactItems builds n add taps of a heart on message 1, ids prefix-0..prefix-(n-1).
func reactItems(prefix string, n int) []proto.ReactItem {
	out := make([]proto.ReactItem, n)
	for i := range out {
		out[i] = proto.ReactItem{ClientReactID: fmt.Sprintf("%s-%d", prefix, i), ReactKey: "heart", Op: "add", ServerID: 1}
	}
	return out
}

// reactBatch writes one REACT and reads its REACT_ACK_BATCH.
func (c *client) reactBatch(conv int64, its []proto.ReactItem) proto.ReactAckBatchMsg {
	c.t.Helper()
	c.write(proto.React, proto.ReactBatchMsg{ConvID: conv, Items: its})
	var a proto.ReactAckBatchMsg
	c.expect(proto.ReactAckBatch, &a)
	return a
}

// stubReactCore is a core that answers every /react_batch with ok for each item and counts them.
func stubReactCore(t *testing.T, batches *atomic.Int64) *httptest.Server {
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/react_batch" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		batches.Add(1)
		var in proto.ReactBatchMsg
		json.NewDecoder(r.Body).Decode(&in)
		out := proto.ReactAckBatchMsg{ConvID: in.ConvID}
		for _, it := range in.Items {
			out.Items = append(out.Items, proto.ReactAckItem{ClientReactID: it.ClientReactID, Status: proto.AckOK, Rev: 1})
		}
		json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(core.Close)
	return core
}

// TestReactUpdatePushedToTappingDevice (R5, diagram 2b): a REACT is answered with REACT_ACK_BATCH
// {rev, pts}, and the `react` update goes to EVERY device of every member, the tapping device
// included, carrying the message's full set at its rev and the tap's client_react_id.
func TestReactUpdatePushedToTappingDevice(t *testing.T) {
	s := startStackFull(t)
	phone, laptop, bob := dial(t, s.addr, "alice", "phone"), dial(t, s.addr, "alice", "laptop"), dial(t, s.addr, "bob", "pc")
	msg := phone.sendOne(1, proto.SendItem{ClientMsgID: "c-1", Body: "hi"})
	if got := bob.readUpdates(1, 3*time.Second); len(got) != 1 {
		t.Fatalf("bob got %+v, want the message", got)
	}
	if got := laptop.readUpdates(1, 3*time.Second); len(got) != 1 {
		t.Fatalf("laptop got %+v, want the message", got)
	}

	ack := phone.reactBatch(1, []proto.ReactItem{{ClientReactID: "t-1", ReactKey: "like", Op: "add", ServerID: msg.ServerID}})
	if ack.Status != "" || len(ack.Items) != 1 || ack.Items[0].Status != proto.AckOK || ack.Items[0].Rev != 1 ||
		ack.Items[0].Pts == 0 || ack.Items[0].PtsCount != 1 {
		t.Fatalf("REACT_ACK_BATCH = %+v, want ok at rev 1 with a pts", ack)
	}
	for who, c := range map[string]*client{"alice/phone": phone, "alice/laptop": laptop, "bob/pc": bob} {
		got := c.readUpdates(1, 3*time.Second)
		if len(got) != 1 {
			t.Fatalf("%s got %+v, want the react update", who, got)
		}
		u := got[0]
		if u.Kind != proto.UpdateReact || u.ServerID != msg.ServerID || u.React == nil || u.React.Rev != 1 ||
			len(u.React.Rows) != 1 || u.React.Rows[0] != (proto.MessageReactMsg{User: "alice", ReactKey: "like", Count: 1}) ||
			u.React.Op == nil || u.React.Op.ClientReactID != "t-1" || u.React.Op.User != "alice" || u.React.Op.Device != "phone" {
			t.Fatalf("%s update = %+v (react %+v)", who, u, u.React)
		}
		if who == "alice/phone" && u.Pts != ack.Items[0].Pts {
			t.Fatalf("the tapping device's pushed pts = %d, the ACK says %d", u.Pts, ack.Items[0].Pts)
		}
	}
}

// TestReactRateLimitedWhole (R3): the device bucket counts taps, not frames. With a burst of 40, 36
// taps pass in three batches; a batch of 12 after them does not fit and is answered whole with
// REACT_ACK_BATCH rate_limited and a retry_after, and never reaches the core. A react flood does
// not spend the device's SEND budget.
func TestReactRateLimitedWhole(t *testing.T) {
	var batches atomic.Int64
	core := stubReactCore(t, &batches)
	addr := startStubCS(t, core.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 40 })
	c := dial(t, addr, "alice", "phone")
	for i := range 3 {
		if a := c.reactBatch(1, reactItems(fmt.Sprint("b", i), 12)); a.Status != "" || len(a.Items) != 12 {
			t.Fatalf("batch %d: %+v, want 12 verdicts", i, a)
		}
	}
	a := c.reactBatch(1, reactItems("over", 12))
	if a.Status != proto.BatchRateLimit || a.RetryAfterMs < 1 || len(a.Items) != 0 || a.ConvID != 1 {
		t.Fatalf("4th batch: %+v, want rate_limited for conv 1 with retry_after_ms >= 1", a)
	}
	if n := batches.Load(); n != 3 {
		t.Fatalf("core saw %d react batches, want 3: a limited batch must not reach the core", n)
	}
	if a := c.sendBatch(1, items("m", 1)); a.Status != "" {
		t.Fatalf("a SEND after a react flood: %+v, want a verdict (separate budgets)", a)
	}
}

// TestReactAccountLimitAcrossDevices (R3): two devices of one user share the account's react window
// (60 taps a second, in Redis rl:react:acct:{user}), separate from the SEND window. Another user is
// not affected.
func TestReactAccountLimitAcrossDevices(t *testing.T) {
	var batches atomic.Int64
	core := stubReactCore(t, &batches)
	rdb := testenv.Redis(t)
	addr := startStubCS(t, core.URL, func(c *Config) {
		c.ReactRate, c.ReactBurst = 1000, 1000 // the device buckets never bind here
		c.ReactAccounts = csredis.NewReactLimiter(rdb, 60, 10*time.Second)
	})
	phone, laptop := dial(t, addr, "alice", "phone"), dial(t, addr, "alice", "laptop")
	for i := range 5 {
		dev := phone
		if i%2 == 1 {
			dev = laptop
		}
		if a := dev.reactBatch(1, reactItems(fmt.Sprint("a", i), 12)); a.Status != "" {
			t.Fatalf("batch %d (60 in all): %+v, want verdicts", i, a)
		}
	}
	if a := laptop.reactBatch(1, reactItems("over", 1)); a.Status != proto.BatchRateLimit || a.RetryAfterMs < 1 {
		t.Fatalf("61st tap of alice: %+v, want rate_limited", a)
	}
	if n, _ := rdb.Get(t.Context(), "rl:react:acct:alice").Int(); n != 60 {
		t.Fatalf("rl:react:acct:alice = %d, want 60", n)
	}
	bob := dial(t, addr, "bob", "pc")
	if a := bob.reactBatch(1, reactItems("bob", 12)); a.Status != "" {
		t.Fatalf("bob: %+v, want verdicts (his own window)", a)
	}
}
