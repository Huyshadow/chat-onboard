package breaker

import (
	"testing"
	"time"
)

// TestBreakerStates (ZL-M6 WP5) walks the whole cycle on a fake clock: closed until the 3rd
// failure in a row, open (everyone refused) until the cooldown, then exactly one probe; a failed
// probe reopens it, a successful one closes it and resets the count.
func TestBreakerStates(t *testing.T) {
	now := time.Unix(0, 0)
	b := New(3, 2*time.Second, func() time.Time { return now })
	for range 2 {
		b.Failure()
	}
	if !b.Allow() || b.State() != Closed {
		t.Fatal("open after 2 failures, want closed until 3")
	}
	b.Success()
	b.Failure()
	b.Failure()
	if b.State() != Closed {
		t.Fatal("a success in between must reset the count")
	}
	b.Failure()
	if b.State() != Open || b.Allow() {
		t.Fatal("not open after 3 failures in a row")
	}
	now = now.Add(1999 * time.Millisecond)
	if b.Allow() {
		t.Fatal("allowed before the cooldown")
	}
	now = now.Add(time.Millisecond)
	if !b.Allow() || b.Allow() || b.State() != HalfOpen {
		t.Fatal("after the cooldown exactly one probe must be allowed")
	}
	b.Failure()
	if b.State() != Open || b.Allow() {
		t.Fatal("a failed probe must reopen the breaker")
	}
	now = now.Add(2 * time.Second)
	if !b.Allow() {
		t.Fatal("no probe after the second cooldown")
	}
	b.Success()
	if b.State() != Closed || !b.Allow() || !b.Allow() {
		t.Fatal("a successful probe must close the breaker")
	}
}

// TestAbandonedProbe (ZL-M6 review): the half-open probe's caller gave up, so neither Success nor
// Failure ever arrives. The breaker must not stay half-open, refusing every call forever: after
// another cooldown it lets a fresh probe through.
func TestAbandonedProbe(t *testing.T) {
	now := time.Unix(0, 0)
	b := New(1, time.Second, func() time.Time { return now })
	b.Failure()
	now = now.Add(time.Second)
	if !b.Allow() {
		t.Fatal("no probe after the cooldown")
	}
	now = now.Add(999 * time.Millisecond)
	if b.Allow() {
		t.Fatal("a second probe while the first may still report")
	}
	now = now.Add(time.Millisecond)
	if !b.Allow() {
		t.Fatal("stuck half-open: an abandoned probe blocked every call")
	}
}

// TestSetKeepsOneBreakerPerPeer: one dead core must not open the circuit for its healthy
// neighbours. The set hands the SAME breaker back for a key (so failures accumulate) and a
// different one per peer.
func TestSetKeepsOneBreakerPerPeer(t *testing.T) {
	now := time.Unix(0, 0)
	s := NewSet(2, time.Second, func() time.Time { return now })
	a := s.For("http://core-1")
	if s.For("http://core-1") != a {
		t.Fatal("For returned a new breaker for a known key; failures could never accumulate")
	}
	a.Failure()
	a.Failure()
	if a.State() != Open {
		t.Fatal("core-1 breaker should be open after 2 failures")
	}
	if b := s.For("http://core-2"); b == a || b.State() != Closed || !b.Allow() {
		t.Fatal("core-2 shares core-1's open breaker")
	}
}
