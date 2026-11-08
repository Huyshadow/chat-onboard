// Package session holds the CS policies that need no socket, no HTTP client and no Redis: the retry
// budget, the SEND rate limit, the order a CS tries cores in, and the cursor coalescing rules.
// The TCP adapter owns the sockets and calls these; each is a move of the code that used to sit
// in package cs, with the private names capitalized and the bodies unchanged.
package session

import "sync"

// Retry budget defaults (ZL-M7 A14): retries may add at most 10% to the calls this CS makes, plus
// a burst of 10 for a quiet CS that meets its first failure.
const (
	DefaultRetryRatio = 0.1
	RetryBudgetMax    = 10
)

// RetryBudget limits how many of the CS's core calls are retries (handbook ch12, the SRE book's
// "retry budget"). Every client request deposits ratio tokens, every retry to another core
// withdraws one. In normal times retries are rare and the budget stays full, so failover works
// as before. When every core is overloaded and answering 503, retrying each request on every
// core would multiply the load on the cluster that is already drowning (a retry storm); with
// the budget spent, the CS answers "retry" after one attempt and the clients' jittered backoff
// spreads the load out instead. Safe to drop retries because the client resends anyway.
type RetryBudget struct {
	mu     sync.Mutex
	tokens int64 // in thousandths of a retry: ten deposits of 0.1 must make exactly 1.0, which float64 doesn't
	ratio  int64
	max    int64
}

// milli is one retry in budget units.
const milli = 1000

// NewRetryBudget starts full.
func NewRetryBudget(ratio, max float64) *RetryBudget {
	return &RetryBudget{tokens: int64(max * milli), ratio: int64(ratio * milli), max: int64(max * milli)}
}

// Deposit is called once per client request.
func (b *RetryBudget) Deposit() {
	b.mu.Lock()
	b.tokens = min(b.max, b.tokens+b.ratio)
	b.mu.Unlock()
}

// Withdraw reports whether one retry is allowed, and pays for it.
func (b *RetryBudget) Withdraw() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.tokens < milli {
		return false
	}
	b.tokens -= milli
	return true
}
