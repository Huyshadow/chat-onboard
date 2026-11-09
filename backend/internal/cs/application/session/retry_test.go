package session

import "testing"

// TestBudgetArithmetic: each request deposits 0.1, each retry withdraws 1, the balance is capped.
func TestBudgetArithmetic(t *testing.T) {
	b := NewRetryBudget(0.1, 2)
	if !b.Withdraw() || !b.Withdraw() || b.Withdraw() {
		t.Fatal("a full budget of 2 must allow exactly 2 retries")
	}
	for range 10 {
		b.Deposit()
	}
	if !b.Withdraw() || b.Withdraw() {
		t.Fatal("10 requests at 10% must earn exactly 1 retry")
	}
	for range 1000 {
		b.Deposit()
	}
	if b.tokens != 2*milli {
		t.Fatalf("balance %v, want capped at 2", b.tokens)
	}
}
