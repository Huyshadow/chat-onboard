package cs

import "sync"

// Retry budget defaults (ZL-M7 A14): retries may add at most 10% to the calls this CS makes, plus
// a burst of 10 for a quiet CS that meets its first failure.
const (
	defaultRetryRatio = 0.1
	retryBudgetMax    = 10
)

// retryBudget limits how many of the CS's core calls are retries (handbook ch12, the SRE book's
// "retry budget"). Every client request deposits ratio tokens, every retry to another core
// withdraws one. In normal times retries are rare and the budget stays full, so failover works
// as before. When every core is overloaded and answering 503, retrying each request on every
// core would multiply the load on the cluster that is already drowning (a retry storm); with
// the budget spent, the CS answers "retry" after one attempt and the clients' jittered backoff
// spreads the load out instead. Safe to drop retries because the client resends anyway.
type retryBudget struct {
	mu     sync.Mutex
	tokens int64 // in thousandths of a retry: ten deposits of 0.1 must make exactly 1.0, which float64 doesn't
	ratio  int64
	max    int64
}

// milli is one retry in budget units.
const milli = 1000

// newRetryBudget starts full.
func newRetryBudget(ratio, max float64) *retryBudget {
	return &retryBudget{tokens: int64(max * milli), ratio: int64(ratio * milli), max: int64(max * milli)}
}

// deposit is called once per client request.
func (b *retryBudget) deposit() {
	b.mu.Lock()
	b.tokens = min(b.max, b.tokens+b.ratio)
	b.mu.Unlock()
}

// withdraw reports whether one retry is allowed, and pays for it.
func (b *retryBudget) withdraw() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.tokens < milli {
		return false
	}
	b.tokens -= milli
	return true
}
