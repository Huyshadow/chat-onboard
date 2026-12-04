package observability

import (
	"regexp"
	"testing"
)

// TestUserHash: a user id becomes 12 lowercase hex characters, the same every time and different per
// user, and the id itself never appears in it. The value is the first 12 hex of sha256("alice"), the
// recipe the client and the collector share (spec envelope field user_hash).
func TestUserHash(t *testing.T) {
	got := UserHash("alice")
	if !regexp.MustCompile(`^[0-9a-f]{12}$`).MatchString(got) {
		t.Fatalf("UserHash(alice) = %q, want 12 lowercase hex characters", got)
	}
	if got != "2bd806c97f0e" {
		t.Errorf("UserHash(alice) = %q, want 2bd806c97f0e (sha256 prefix)", got)
	}
	if again := UserHash("alice"); again != got {
		t.Errorf("not stable: %q then %q", got, again)
	}
	if UserHash("bob") == got {
		t.Error("two users share a hash")
	}
	if UserHash("") == "" {
		t.Error(`UserHash("") is empty; the hash of nothing is still 12 hex`)
	}
}
