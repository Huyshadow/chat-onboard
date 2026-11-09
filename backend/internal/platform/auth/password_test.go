package auth

import (
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

// TestHashVerifyRoundTrip: the right password verifies, a wrong one does not, and the stored
// string carries the pinned Argon2id parameters so a later reader knows how it was made.
func TestHashVerifyRoundTrip(t *testing.T) {
	h, err := HashPassword("s3cret")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(h, "$argon2id$v=19$m=19456,t=2,p=1$") {
		t.Fatalf("hash = %q", h)
	}
	if !VerifyPassword(h, "s3cret") {
		t.Fatal("right password refused")
	}
	if VerifyPassword(h, "wrong") {
		t.Fatal("wrong password accepted")
	}
}

// TestHashesAreSalted: a fresh random salt per hash, so equal passwords do not look equal.
func TestHashesAreSalted(t *testing.T) {
	a, _ := HashPassword("same")
	b, _ := HashPassword("same")
	if a == b {
		t.Fatal("two hashes of one password are identical")
	}
}

// TestVerifyRejectsGarbage: a malformed string, or one whose parameters are weaker than the
// constants (an attacker who can write the table must not be able to downgrade the cost), is false.
func TestVerifyRejectsGarbage(t *testing.T) {
	if VerifyPassword("not-a-hash", "x") {
		t.Fatal("garbage accepted")
	}
	salt := base64.RawStdEncoding.EncodeToString(make([]byte, 16))
	key := base64.RawStdEncoding.EncodeToString(make([]byte, 32))
	for _, weak := range []string{
		"$argon2id$v=19$m=1,t=2,p=1$" + salt + "$" + key,
		"$argon2id$v=19$m=19456,t=1,p=1$" + salt + "$" + key,
		"$argon2id$v=19$m=19456,t=2,p=0$" + salt + "$" + key,
		"$argon2i$v=19$m=19456,t=2,p=1$" + salt + "$" + key,
		"$argon2id$v=19$m=19456,t=2,p=1$" + salt + "$",
	} {
		if VerifyPassword(weak, "x") {
			t.Fatalf("accepted %q", weak)
		}
	}
}

// TestDummyVerify just has to run without panicking; its point is the cost, not a result.
func TestDummyVerify(t *testing.T) { DummyVerify("anything") }

func TestNormalizeLogin(t *testing.T) {
	got, err := NormalizeLogin(" Alice ")
	if err != nil || got != "alice" {
		t.Fatalf("got %q, %v", got, err)
	}
	if got, err := NormalizeLogin("a.b_c-9"); err != nil || got != "a.b_c-9" {
		t.Fatalf("got %q, %v", got, err)
	}
	for _, bad := range []string{"", "   ", "a b", strings.Repeat("a", 65), "ALICE@x"} {
		if _, err := NormalizeLogin(bad); !errors.Is(err, ErrBadLogin) {
			t.Fatalf("NormalizeLogin(%q) err = %v", bad, err)
		}
	}
	if _, err := NormalizeLogin(strings.Repeat("a", 64)); err != nil {
		t.Fatalf("64 chars refused: %v", err)
	}
}
