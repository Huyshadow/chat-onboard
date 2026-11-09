package auth

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/argon2"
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

// phc formats a PHC string by hand so a test can pick any parameters, including ones HashPassword
// would never produce.
func phc(variant string, m, t uint32, p uint8, salt, key []byte) string {
	return fmt.Sprintf("$%s$v=%d$m=%d,t=%d,p=%d$%s$%s", variant, argon2.Version, m, t, p,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key))
}

// TestVerifyRejectsGarbage: a malformed string is false rather than a panic.
func TestVerifyRejectsGarbage(t *testing.T) {
	if VerifyPassword("not-a-hash", "x") {
		t.Fatal("garbage accepted")
	}
	salt := make([]byte, 16)
	if VerifyPassword(phc("argon2id", argonMemory, argonTime, argonThreads, salt, nil), "x") {
		t.Fatal("empty key accepted")
	}
}

// TestVerifyRefusesDowngrade: a stored hash made with a REAL derivation of the right password but
// weaker parameters (or the argon2i variant) must still be refused, so the cost cannot be lowered
// by editing a row. The keys are genuine, so only the downgrade guard can make these false.
func TestVerifyRefusesDowngrade(t *testing.T) {
	const pw = "s3cret"
	salt := bytes.Repeat([]byte{7}, argonSaltLen)
	id := func(m, tm uint32, p uint8) []byte {
		return argon2.IDKey([]byte(pw), salt, tm, m, p, argonKeyLen)
	}
	// Control: the same construction with the real constants verifies, so a false below is
	// the guard and not a bug in this helper.
	if !VerifyPassword(phc("argon2id", argonMemory, argonTime, argonThreads, salt, id(argonMemory, argonTime, argonThreads)), pw) {
		t.Fatal("control hash refused")
	}
	cases := map[string]string{
		"low memory": phc("argon2id", 4096, argonTime, argonThreads, salt, id(4096, argonTime, argonThreads)),
		"one pass":   phc("argon2id", argonMemory, 1, argonThreads, salt, id(argonMemory, 1, argonThreads)),
		"argon2i": phc("argon2i", argonMemory, argonTime, argonThreads, salt,
			argon2.Key([]byte(pw), salt, argonTime, argonMemory, argonThreads, argonKeyLen)),
		// argon2 itself panics on p=0, so no real hash exists; the string claims p=0 over a
		// p=1 key, and without the guard the derivation would panic instead of returning false.
		"zero lanes": phc("argon2id", argonMemory, argonTime, 0, salt, id(argonMemory, argonTime, argonThreads)),
	}
	for name, enc := range cases {
		if VerifyPassword(enc, pw) {
			t.Errorf("%s: downgraded hash accepted", name)
		}
	}
}

// TestVerifyRefusesOversized: parameters above the caps return false immediately, without running
// the derivation (m=4294967295 would otherwise try to allocate ~4 TiB; a huge t would spin).
func TestVerifyRefusesOversized(t *testing.T) {
	salt := make([]byte, argonSaltLen)
	key := make([]byte, argonKeyLen)
	cases := map[string]string{
		"huge memory":  phc("argon2id", 4294967295, argonTime, argonThreads, salt, key),
		"memory +1":    phc("argon2id", argonMaxMemory+1, argonTime, argonThreads, salt, key),
		"huge time":    phc("argon2id", argonMemory, 4294967295, argonThreads, salt, key),
		"time +1":      phc("argon2id", argonMemory, argonMaxTime+1, argonThreads, salt, key),
		"huge threads": phc("argon2id", argonMemory, argonTime, 255, salt, key),
	}
	for name, enc := range cases {
		start := time.Now()
		if VerifyPassword(enc, "x") {
			t.Errorf("%s: accepted", name)
		}
		// One real derivation is ~100ms+; a refusal is microseconds.
		if d := time.Since(start); d > 50*time.Millisecond {
			t.Errorf("%s: took %s, the derivation must not run", name, d)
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
