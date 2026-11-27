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

// TestBucketTakeN (v1/2): a SEND_BATCH of n messages costs n tokens, all or none: a batch that
// does not fit is refused whole with the wait until n tokens are there, and spends nothing. A
// batch bigger than the whole burst only needs a full bucket (it could never pass otherwise) and
// leaves the bucket in debt.
func TestBucketTakeN(t *testing.T) {
	now := time.Unix(0, 0)
	b := NewBucket(10, 40, func() time.Time { return now })
	for range 35 {
		if ok, _ := b.Take(); !ok {
			t.Fatal("a full bucket refused")
		}
	}
	if ok, wait := b.TakeN(12); ok || wait != 700*time.Millisecond {
		t.Fatalf("12 with 5 left: ok=%v wait=%s, want refused with 700ms", ok, wait)
	}
	if ok, _ := b.TakeN(5); !ok {
		t.Fatal("the refused batch spent tokens: 5 no longer fit")
	}
	big := NewBucket(10, 5, func() time.Time { return now })
	if ok, _ := big.TakeN(12); !ok {
		t.Fatal("a batch bigger than the burst never passes a full bucket")
	}
	if ok, wait := big.TakeN(1); ok || wait != 800*time.Millisecond {
		t.Fatalf("after the oversized batch: ok=%v wait=%s, want refused with 800ms (7 tokens of debt)", ok, wait)
	}
}
