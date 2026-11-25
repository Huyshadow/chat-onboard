package redis

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/huydang/backend/internal/testenv"
)

func TestNodeClaimExclusive(t *testing.T) {
	rdb := testenv.Redis(t)
	ctx := context.Background()
	c := NewNodeClaim(rdb, 200*time.Millisecond)

	if err := c.Claim(ctx, 2, "core-a"); err != nil {
		t.Fatalf("A claim: %v", err)
	}
	if err := c.Claim(ctx, 2, "core-b"); !errors.Is(err, ErrNodeTaken) {
		t.Fatalf("B claim while A holds = %v, want ErrNodeTaken", err)
	}
	if ok, err := c.Renew(ctx, 2, "core-b"); err != nil || ok {
		t.Fatalf("B renew of A's claim = (%v, %v), want (false, nil)", ok, err)
	}
	if ok, err := c.Renew(ctx, 2, "core-a"); err != nil || !ok {
		t.Fatalf("A renew = (%v, %v), want (true, nil)", ok, err)
	}
	testenv.Eventually(t, 2*time.Second, "A's claim to run out", func() bool {
		return c.Claim(ctx, 2, "core-b") == nil
	})
	if err := c.Release(ctx, 2, "core-a"); err != nil {
		t.Fatalf("A release of B's claim: %v", err)
	}
	if err := c.Claim(ctx, 2, "core-a"); !errors.Is(err, ErrNodeTaken) {
		t.Fatalf("A's release must not free B's claim, got %v", err)
	}
	if err := c.Release(ctx, 2, "core-b"); err != nil {
		t.Fatal(err)
	}
	if err := c.Claim(ctx, 2, "core-a"); err != nil {
		t.Fatalf("claim after release: %v", err)
	}
}
