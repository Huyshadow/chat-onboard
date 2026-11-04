package sequencer

import (
	"context"
	"strings"
	"testing"

	"github.com/huydang/backend/internal/testenv"
)

// TestClaimRefusesDuplicateNode (ZL-M6, audit A4): a second core started with a name already in
// use at another address must refuse to run; the same name at the same address (a quick restart
// after kill -9) must not be blocked by its own previous entry.
func TestClaimRefusesDuplicateNode(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	a := NewLeases(rdb, "core-1", "http://127.0.0.1:8001", nil)
	a.Tick(ctx)
	twin := NewLeases(rdb, "core-1", "http://127.0.0.1:9999", nil)
	if err := twin.Claim(ctx); err == nil || !strings.Contains(err.Error(), "already used") {
		t.Fatalf("Claim of a used name = %v, want a refusal", err)
	}
	restarted := NewLeases(rdb, "core-1", "http://127.0.0.1:8001", nil)
	restarted.Mode = "kafka" // even a restart into the other mode is its own previous life
	if err := restarted.Claim(ctx); err != nil {
		t.Fatalf("restart of the same core refused: %v", err)
	}
}

// TestClaimRefusesMixedMode (ZL-M6, audit A3): a kafka core next to a live direct core must
// refuse to start. Mixed mode used to be "not supported" in the README only, and silently made
// the counter and replay come out short.
func TestClaimRefusesMixedMode(t *testing.T) {
	ctx := context.Background()
	rdb := testenv.Redis(t)
	NewLeases(rdb, "core-1", "http://a", nil).Tick(ctx)
	k := NewLeases(rdb, "core-2", "http://b", nil)
	k.Mode = "kafka"
	if err := k.Claim(ctx); err == nil || !strings.Contains(err.Error(), "mixed bus modes") {
		t.Fatalf("Claim of a kafka core next to a direct one = %v, want a refusal", err)
	}
	if err := NewLeases(rdb, "core-2", "http://b", nil).Claim(ctx); err != nil {
		t.Fatalf("a second direct core refused: %v", err)
	}
}
