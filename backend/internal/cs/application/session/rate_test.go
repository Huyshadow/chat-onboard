package session

import (
	"testing"
	"time"
)

// TestBucket (ZL-M6 WP10): a token bucket starts full, refuses once empty with the exact wait
// until the next token, and refills at its rate.
func TestBucket(t *testing.T) {
	now := time.Unix(0, 0)
	b := NewBucket(10, 2, func() time.Time { return now })
	for range 2 {
		if ok, _ := b.Take(); !ok {
			t.Fatal("a full bucket refused")
		}
	}
	if ok, wait := b.Take(); ok || wait != 100*time.Millisecond {
		t.Fatalf("empty bucket: ok=%v wait=%s, want refused with 100ms", ok, wait)
	}
	now = now.Add(100 * time.Millisecond)
	if ok, _ := b.Take(); !ok {
		t.Fatal("no token after one refill interval")
	}
}
