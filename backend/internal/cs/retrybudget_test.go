package cs

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

// TestRetryBudgetCapsAStorm (ZL-M7 A14, handbook ch12 "retry budgets for storms"): every core
// answers 503 (overloaded, not dead, so no breaker opens). Without a budget each client request
// becomes one call per core: the CS multiplies the load on a cluster that is already drowning.
// With a 10% budget, once the starting tokens are spent the CS makes about 1.1 calls per request
// and hands "retry" back to the client, whose jittered backoff spreads the retries out.
func TestRetryBudgetCapsAStorm(t *testing.T) {
	var hits atomic.Int64
	busy := func() *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			w.Write([]byte(`{"code":"retry"}`))
		}))
	}
	a, b, c := busy(), busy(), busy()
	defer a.Close()
	defer b.Close()
	defer c.Close()
	s := New(Config{Node: "cs-1", Cores: []string{a.URL, b.URL, c.URL}})
	sess := &session{user: "bob", device: "pc"}
	const requests = 1000
	for range requests {
		if err := s.call(context.Background(), sess, "/inbox", struct{}{}, nil); err == nil {
			t.Fatal("a call to all-busy cores succeeded")
		}
	}
	perRequest := float64(hits.Load()) / requests
	if perRequest > 1.15 {
		t.Fatalf("%.2f core calls per request, want ≤ 1.15 (no budget would be 3.0)", perRequest)
	}
	t.Logf("all cores busy: %.2f calls per request (no budget: 3.00)", perRequest)
}

// TestRetryBudgetStillFailsOver: in normal times retries are rare, the budget is full, and a
// request whose first core fails still reaches the next one, as before ZL-M7.
func TestRetryBudgetStillFailsOver(t *testing.T) {
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer bad.Close()
	good := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"items":[]}`))
	}))
	defer good.Close()
	s := New(Config{Node: "cs-1", Cores: []string{bad.URL, good.URL}})
	sess := &session{user: "bob", device: "pc"}
	for i := range 20 {
		if err := s.call(context.Background(), sess, "/inbox", struct{}{}, nil); err != nil {
			t.Fatalf("call %d: %v (failover to the healthy core should still work)", i, err)
		}
	}
}

// TestBudgetArithmetic: each request deposits 0.1, each retry withdraws 1, the balance is capped.
func TestBudgetArithmetic(t *testing.T) {
	b := newRetryBudget(0.1, 2)
	if !b.withdraw() || !b.withdraw() || b.withdraw() {
		t.Fatal("a full budget of 2 must allow exactly 2 retries")
	}
	for range 10 {
		b.deposit()
	}
	if !b.withdraw() || b.withdraw() {
		t.Fatal("10 requests at 10% must earn exactly 1 retry")
	}
	for range 1000 {
		b.deposit()
	}
	if b.tokens != 2*milli {
		t.Fatalf("balance %v, want capped at 2", b.tokens)
	}
}
