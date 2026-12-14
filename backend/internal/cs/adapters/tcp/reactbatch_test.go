package tcp

import (
	"encoding/json"
	"expvar"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/huydang/backend/internal/contract/proto"
	csredis "github.com/huydang/backend/internal/cs/adapters/redis"
	"github.com/huydang/backend/internal/platform/observability/metrics"
	"github.com/huydang/backend/internal/testenv"
)

// reactOps builds n add ops of a heart on message 1, ids prefix-0..prefix-(n-1).
func reactOps(prefix string, n int) []proto.ReactOp {
	out := make([]proto.ReactOp, n)
	for i := range out {
		out[i] = proto.ReactOp{ClientReactID: fmt.Sprintf("%s-%d", prefix, i), Msg: 1, Op: proto.ReactOpAdd, Emoji: "heart"}
	}
	return out
}

// reactBatch writes one REACT and reads its REACT_ACK_BATCH.
func (c *client) reactBatch(conv int64, ops []proto.ReactOp) proto.ReactAckBatchMsg {
	c.t.Helper()
	c.write(proto.React, proto.ReactBatchMsg{Conv: conv, Ops: ops})
	var a proto.ReactAckBatchMsg
	c.expect(proto.ReactAckBatch, &a)
	return a
}

// reactCore is a stub core for /react_batch. It records every batch it sees; a batch with
// over_budget_ms > 0 is answered RATE_LIMITED unless knownOverBudget says the core already knows it.
type reactCore struct {
	srv *httptest.Server

	mu              sync.Mutex
	batches         []proto.ReactBatchMsg
	knownOverBudget bool
}

func newReactCore(t *testing.T) *reactCore {
	rc := &reactCore{}
	rc.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/react_batch" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		var in proto.ReactBatchMsg
		json.NewDecoder(r.Body).Decode(&in)
		rc.mu.Lock()
		rc.batches = append(rc.batches, in)
		known := rc.knownOverBudget
		rc.mu.Unlock()
		out := proto.ReactAckBatchMsg{Conv: in.Conv, Status: proto.ReactStatusOK}
		for _, op := range in.Ops {
			out.IDs = append(out.IDs, op.ClientReactID)
		}
		if in.OverBudgetMs > 0 && !known {
			out.Status, out.RetryAfterMs = proto.ReactStatusRateLimited, in.OverBudgetMs
		} else {
			for i, op := range in.Ops {
				out.Seqs = append(out.Seqs, proto.ReactOpSeq{ClientReactID: op.ClientReactID, Seq: int64(i + 1)})
			}
		}
		json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(rc.srv.Close)
	return rc
}

func (rc *reactCore) seen() []proto.ReactBatchMsg {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]proto.ReactBatchMsg(nil), rc.batches...)
}

// TestReactBatchNoCap (D1): a batch of 40 ops is relayed whole, and the ACK lists its ids and seqs in order.
func TestReactBatchNoCap(t *testing.T) {
	rc := newReactCore(t)
	addr := startStubCS(t, rc.srv.URL, func(c *Config) { c.ReactRate = -1 })
	c := dial(t, addr, "alice", "phone")
	a := c.reactBatch(1, reactOps("n", 40))
	if a.Status != proto.ReactStatusOK || len(a.IDs) != 40 || a.IDs[0] != "n-0" || a.IDs[39] != "n-39" || a.Conv != 1 ||
		len(a.Seqs) != 40 || a.Seqs[0] != (proto.ReactOpSeq{ClientReactID: "n-0", Seq: 1}) ||
		a.Seqs[39] != (proto.ReactOpSeq{ClientReactID: "n-39", Seq: 40}) {
		t.Fatalf("ACK = %+v, want OK for 40 ids with 40 sequences", a)
	}
	if got := rc.seen(); len(got) != 1 || len(got[0].Ops) != 40 || got[0].OverBudgetMs != 0 {
		t.Fatalf("core saw %+v, want one batch of 40 ops, not over budget", got)
	}
}

// TestReactBatchOverBucketForwardsOverBudget (P3): the device bucket counts ops (burst 40). A batch
// over it is NOT answered by the CS: it reaches the core with over_budget_ms > 0, and the core's
// RATE_LIMITED comes back with its retry_after_ms. A client cannot set over_budget_ms itself.
func TestReactBatchOverBucketForwardsOverBudget(t *testing.T) {
	rc := newReactCore(t)
	addr := startStubCS(t, rc.srv.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 40 })
	c := dial(t, addr, "alice", "phone")
	if a := c.reactBatch(1, reactOps("ok", 40)); a.Status != proto.ReactStatusOK {
		t.Fatalf("40 ops within the burst: %+v", a)
	}
	over := reactOps("over", 12)
	c.write(proto.React, proto.ReactBatchMsg{Conv: 1, Ops: over, OverBudgetMs: 1}) // a client's own value is ignored
	var a proto.ReactAckBatchMsg
	c.expect(proto.ReactAckBatch, &a)
	if a.Status != proto.ReactStatusRateLimited || a.RetryAfterMs < 1 || a.Conv != 1 || len(a.IDs) != 12 || len(a.Seqs) != 0 {
		t.Fatalf("over the bucket: %+v, want RATE_LIMITED for conv 1 with retry_after_ms >= 1", a)
	}
	got := rc.seen()
	if len(got) != 2 || got[0].OverBudgetMs != 0 || got[1].OverBudgetMs < 1000 {
		t.Fatalf("core saw %+v, want the second batch forwarded with the bucket's wait (>= 1 s at 0.01/s)", got)
	}
	// A react flood does not spend the device's SEND budget.
	if a := c.sendBatch(1, items("m", 1)); a.Status != "" {
		t.Fatalf("a SEND after a react flood: %+v, want a verdict (separate budgets)", a)
	}
}

// TestReactBatchOverBucketKnownBatchGetsAnswer: over the bucket, a resend the core already knows is
// answered OK by the core: the CS relays the core's answer, it never turns it into RATE_LIMITED.
func TestReactBatchOverBucketKnownBatchGetsAnswer(t *testing.T) {
	rc := newReactCore(t)
	rc.knownOverBudget = true
	addr := startStubCS(t, rc.srv.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 1 })
	c := dial(t, addr, "alice", "phone")
	first := c.reactBatch(1, reactOps("a", 1))
	a := c.reactBatch(1, reactOps("a", 1)) // bucket empty now
	if first.Status != proto.ReactStatusOK || len(first.Seqs) != 1 || a.Status != proto.ReactStatusOK ||
		len(a.Seqs) != 1 || a.Seqs[0] != first.Seqs[0] {
		t.Fatalf("resend over the bucket = %+v, want the core's original sequence %+v", a, first.Seqs)
	}
}

// TestReactBatchOverBudgetCoreDownIsRateLimited: when the core cannot be asked and the device is over
// budget, the CS answers RATE_LIMITED itself (nothing was decided; resend the same batch). Within
// budget the same failure is RETRY.
func TestReactBatchOverBudgetCoreDownIsRateLimited(t *testing.T) {
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/react_batch" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent) // /hello and the rest answer
	}))
	t.Cleanup(down.Close)
	addr := startStubCS(t, down.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 1 })
	c := dial(t, addr, "alice", "phone")
	if a := c.reactBatch(1, reactOps("w", 1)); a.Status != proto.ReactStatusRetry || len(a.IDs) != 1 {
		t.Fatalf("within budget, core down: %+v, want RETRY", a)
	}
	if a := c.reactBatch(1, reactOps("x", 2)); a.Status != proto.ReactStatusRateLimited || a.RetryAfterMs < 1 {
		t.Fatalf("over budget, core down: %+v, want RATE_LIMITED", a)
	}
}

// mapCount reads one key of an expvar.Map counter (0 when absent).
func mapCount(m *expvar.Map, key string) int64 {
	if v, ok := m.Get(key).(*expvar.Int); ok {
		return v.Value()
	}
	return 0
}

// TestReactBatchCountsBucketAndStatus: the device bucket over budget with the core unreachable is
// RATE_LIMITED by the CS itself; it counts once under react_rate_limited{device} and once under
// react_acks{RATE_LIMITED}, still counts in rate_limited (chat slo reads it), and the ACK latency
// histogram sees the batch. A RETRY counts under its own status.
func TestReactBatchCountsBucketAndStatus(t *testing.T) {
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/react_batch" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(down.Close)
	addr := startStubCS(t, down.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 1 })
	c := dial(t, addr, "alice", "phone")
	dev, lim, retry := mapCount(metrics.ReactRateLimited, "device"), mapCount(metrics.ReactAcks, "RATE_LIMITED"), mapCount(metrics.ReactAcks, "RETRY")
	slo, lat := metrics.RateLimited.Value(), metrics.ReactAckLatency.Snapshot().Count
	if a := c.reactBatch(1, reactOps("w", 1)); a.Status != proto.ReactStatusRetry {
		t.Fatalf("within budget, core down: %+v, want RETRY", a)
	}
	if a := c.reactBatch(1, reactOps("x", 2)); a.Status != proto.ReactStatusRateLimited {
		t.Fatalf("over budget, core down: %+v, want RATE_LIMITED", a)
	}
	if got := mapCount(metrics.ReactRateLimited, "device") - dev; got != 1 {
		t.Errorf(`react_rate_limited["device"] grew by %d, want 1`, got)
	}
	if got := mapCount(metrics.ReactAcks, "RATE_LIMITED") - lim; got != 1 {
		t.Errorf(`react_acks["RATE_LIMITED"] grew by %d, want 1`, got)
	}
	if got := mapCount(metrics.ReactAcks, "RETRY") - retry; got != 1 {
		t.Errorf(`react_acks["RETRY"] grew by %d, want 1`, got)
	}
	if got := metrics.RateLimited.Value() - slo; got != 1 {
		t.Errorf("rate_limited grew by %d, want 1 (chat slo still counts REACT limits)", got)
	}
	if got := metrics.ReactAckLatency.Snapshot().Count - lat; got != 2 {
		t.Errorf("react_ack_ms observed %d batches, want 2", got)
	}
}

// TestReactBatchCoreRateLimitCountsCore: a batch within both buckets that the core itself answers
// RATE_LIMITED counts under react_rate_limited{core}; an OK answer counts under react_acks{OK}.
func TestReactBatchCoreRateLimitCountsCore(t *testing.T) {
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/react_batch" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		var in proto.ReactBatchMsg
		json.NewDecoder(r.Body).Decode(&in)
		out := proto.ReactAckBatchMsg{Conv: in.Conv, Status: proto.ReactStatusRateLimited, RetryAfterMs: 100}
		if in.Ops[0].ClientReactID == "ok-0" {
			out = proto.ReactAckBatchMsg{Conv: in.Conv, Status: proto.ReactStatusOK}
		}
		json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(core.Close)
	addr := startStubCS(t, core.URL, func(c *Config) { c.ReactRate = -1 })
	c := dial(t, addr, "alice", "phone")
	coreN, okN := mapCount(metrics.ReactRateLimited, "core"), mapCount(metrics.ReactAcks, "OK")
	c.reactBatch(1, reactOps("rl", 1))
	c.reactBatch(1, reactOps("ok", 1))
	if got := mapCount(metrics.ReactRateLimited, "core") - coreN; got != 1 {
		t.Errorf(`react_rate_limited["core"] grew by %d, want 1`, got)
	}
	if got := mapCount(metrics.ReactAcks, "OK") - okN; got != 1 {
		t.Errorf(`react_acks["OK"] grew by %d, want 1`, got)
	}
}

// TestReactReadIsReserved (v10): REACT_READ (32) is a reserved number; the CS answers bad_request and
// never calls a core. REACT_SIGNAL (33) is server to client only.
func TestReactReadIsReserved(t *testing.T) {
	rc := newReactCore(t)
	addr := startStubCS(t, rc.srv.URL, func(c *Config) {})
	c := dial(t, addr, "alice", "phone")
	for _, typ := range []proto.Type{proto.ReactRead, proto.ReactSignal} {
		c.write(typ, struct{}{})
		var e proto.ErrorMsg
		c.expect(proto.Error, &e)
		if e.Code != proto.CodeBadRequest {
			t.Fatalf("%s: error = %+v, want bad_request", typ, e)
		}
	}
	if got := rc.seen(); len(got) != 0 {
		t.Fatalf("core saw %+v for reserved frames", got)
	}
}

// TestReactAckCarriesSeqAndSignalsOthers (real stack, diagram 2b): a REACT is answered with
// REACT_ACK_BATCH: OK for its ids and no message state (the server keeps no totals; the per-op seqs join
// the ACK with the v11 wire change). The other devices (the sender's laptop and bob) get a REACT_SIGNAL
// {msg, rev, by, effect} (rev carries the seq of the row the tap wrote) and no pts-log update; the
// sending phone gets no signal.
func TestReactAckCarriesSeqAndSignalsOthers(t *testing.T) {
	s := startStackFull(t)
	phone, laptop, bob := dial(t, s.addr, "alice", "phone"), dial(t, s.addr, "alice", "laptop"), dial(t, s.addr, "bob", "pc")
	msg := phone.sendOne(1, proto.SendItem{ClientMsgID: "c-1", Body: "hi"})
	for who, c := range map[string]*client{"bob": bob, "laptop": laptop} {
		if got := c.readUpdates(1, 3*time.Second); len(got) != 1 {
			t.Fatalf("%s got %+v, want the message", who, got)
		}
	}
	before := time.Now().UnixMilli()
	a := phone.reactBatch(1, []proto.ReactOp{{ClientReactID: "t-1", Msg: msg.ServerID, Op: proto.ReactOpAdd, Emoji: "like", Effect: "big"}})
	after := time.Now().UnixMilli()
	if a.ServerTs < before || a.ServerTs > after {
		t.Fatalf("REACT_ACK_BATCH server_ts = %d, want the core's commit clock in [%d, %d]", a.ServerTs, before, after)
	}
	if a.AckEnqueuedMs < a.ServerTs || a.AckEnqueuedMs > after {
		t.Fatalf("ack_enqueued_ms = %d, want the CS clock at or after server_ts (%d) and before %d", a.AckEnqueuedMs, a.ServerTs, after)
	}
	if a.Status != proto.ReactStatusOK || len(a.IDs) != 1 || a.IDs[0] != "t-1" || len(a.Seqs) != 1 || a.Seqs[0].ClientReactID != "t-1" ||
		a.Seqs[0].Seq <= 0 || len(a.Rejected) != 0 {
		t.Fatalf("REACT_ACK_BATCH = %+v, want OK with a sequence for t-1, nothing rejected", a)
	}
	want := proto.ReactSignalItem{Msg: msg.ServerID, By: "alice", Effect: "big"}
	for who, c := range map[string]*client{"bob": bob, "laptop": laptop} {
		var got proto.ReactSignalMsg
		c.expect(proto.ReactSignal, &got)
		// commit_ms is the core's clock after the commit (between the tap and its ACK); every other field is exact.
		if len(got.Msgs) == 1 && (got.Msgs[0].CommitMs < before || got.Msgs[0].CommitMs > after) {
			t.Fatalf("%s signal commit_ms = %d, want in [%d, %d]", who, got.Msgs[0].CommitMs, before, after)
		}
		// The CS stamps the frame: queued after the commit, written after it was queued.
		if len(got.Msgs) == 1 && got.EnqueuedMs < got.Msgs[0].CommitMs || got.WrittenMs < got.EnqueuedMs || got.WrittenMs > time.Now().UnixMilli() {
			t.Fatalf("%s signal enqueued_ms/written_ms = %d/%d, want commit_ms %d <= enqueued <= written <= now", who, got.EnqueuedMs, got.WrittenMs, got.Msgs[0].CommitMs)
		}
		if len(got.Msgs) == 1 {
			got.Msgs[0].CommitMs = 0
		}
		if got.Type != proto.ReactSignalType || got.Conv != 1 || got.Seq != a.Seqs[0].Seq || len(got.Msgs) != 1 || got.Msgs[0] != want {
			t.Fatalf("%s signal = %+v, want %+v", who, got, want)
		}
	}
	phone.none(500 * time.Millisecond)
}

// TestReactAccountLimitAcrossDevices (R3): two devices of one user share the account's react window
// (60 ops in Redis rl:react:acct:{user}), separate from the SEND window; a batch over it is forwarded
// to the core as over budget and answered RATE_LIMITED. Another user is not affected.
func TestReactAccountLimitAcrossDevices(t *testing.T) {
	rc := newReactCore(t)
	rdb := testenv.Redis(t)
	addr := startStubCS(t, rc.srv.URL, func(c *Config) {
		c.ReactRate, c.ReactBurst = 1000, 1000 // the device buckets never bind here
		c.ReactAccounts = csredis.NewReactLimiter(rdb, 60, 10*time.Second)
	})
	phone, laptop := dial(t, addr, "alice", "phone"), dial(t, addr, "alice", "laptop")
	for i := range 5 {
		dev := phone
		if i%2 == 1 {
			dev = laptop
		}
		if a := dev.reactBatch(1, reactOps(fmt.Sprint("a", i), 12)); a.Status != proto.ReactStatusOK {
			t.Fatalf("batch %d (60 in all): %+v, want OK", i, a)
		}
	}
	if a := laptop.reactBatch(1, reactOps("over", 1)); a.Status != proto.ReactStatusRateLimited || a.RetryAfterMs < 1 {
		t.Fatalf("61st op of alice: %+v, want RATE_LIMITED", a)
	}
	if n, _ := rdb.Get(t.Context(), "rl:react:acct:alice").Int(); n != 60 {
		t.Fatalf("rl:react:acct:alice = %d, want 60", n)
	}
	bob := dial(t, addr, "bob", "pc")
	if a := bob.reactBatch(1, reactOps("bob", 12)); a.Status != proto.ReactStatusOK {
		t.Fatalf("bob: %+v, want OK (his own window)", a)
	}
}

// TestReactAckStampsEnqueuedMs (react observability): every REACT_ACK_BATCH the CS queues carries
// ack_enqueued_ms, its own clock at that moment: an OK from the core, a RATE_LIMITED, and the RETRY the CS
// answers itself when the core cannot be reached. The core's server_ts stays the core's.
func TestReactAckStampsEnqueuedMs(t *testing.T) {
	rc := newReactCore(t)
	addr := startStubCS(t, rc.srv.URL, func(c *Config) { c.ReactRate, c.ReactBurst = 0.01, 1 })
	c := dial(t, addr, "alice", "phone")
	before := time.Now().UnixMilli()
	ok := c.reactBatch(1, reactOps("s", 1))
	limited := c.reactBatch(1, reactOps("l", 3))
	after := time.Now().UnixMilli()
	if ok.Status != proto.ReactStatusOK || limited.Status != proto.ReactStatusRateLimited {
		t.Fatalf("acks = %+v, %+v, want OK then RATE_LIMITED", ok, limited)
	}
	for name, a := range map[string]proto.ReactAckBatchMsg{"OK": ok, "RATE_LIMITED": limited} {
		if a.AckEnqueuedMs < before || a.AckEnqueuedMs > after {
			t.Errorf("%s ack_enqueued_ms = %d, want in [%d, %d]", name, a.AckEnqueuedMs, before, after)
		}
	}
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/react_batch" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent) // HELLO still works: only the react call fails
	}))
	t.Cleanup(down.Close)
	c2 := dial(t, startStubCS(t, down.URL, func(c *Config) { c.ReactRate = -1 }), "alice", "phone")
	before = time.Now().UnixMilli()
	retry := c2.reactBatch(1, reactOps("d", 1))
	if retry.Status != proto.ReactStatusRetry || retry.AckEnqueuedMs < before {
		t.Errorf("RETRY ack = %+v, want ack_enqueued_ms >= %d", retry, before)
	}
}
