package e2ee

import (
	"bytes"
	"crypto/rand"
	"errors"
	"testing"
)

// randKey returns a random 32-byte key for tests.
func randKey(t *testing.T) []byte {
	t.Helper()
	k := make([]byte, KeySize)
	if _, err := rand.Read(k); err != nil {
		t.Fatal(err)
	}
	return k
}

// TestAEADRejectsWrongAD pins the AD binding of E2EE.md §3: a server that moves a ciphertext to
// another conversation or sender changes the AD, and Open must refuse it. It also pins
// that a flipped ciphertext bit and a wrong key are refused, and that the happy path works.
func TestAEADRejectsWrongAD(t *testing.T) {
	key := randKey(t)
	ad := []byte("zalo-e2ee/1|conv=1|alice|phone|cm-1|text")
	ct := Seal(key, []byte("hello"), ad)
	pt, err := Open(key, ct, ad)
	if err != nil || string(pt) != "hello" {
		t.Fatalf("round trip: %q, %v", pt, err)
	}
	if _, err := Open(key, ct, []byte("zalo-e2ee/1|conv=2|alice|phone|cm-1|text")); !errors.Is(err, ErrDecrypt) {
		t.Fatalf("moved to conv 2: err = %v, want ErrDecrypt", err)
	}
	bad := bytes.Clone(ct)
	bad[0] ^= 1
	if _, err := Open(key, bad, ad); !errors.Is(err, ErrDecrypt) {
		t.Fatalf("flipped bit: err = %v, want ErrDecrypt", err)
	}
	if _, err := Open(randKey(t), ct, ad); !errors.Is(err, ErrDecrypt) {
		t.Fatalf("wrong key: err = %v, want ErrDecrypt", err)
	}
	if _, err := Open(key[:16], ct, ad); !errors.Is(err, ErrBadKey) {
		t.Fatalf("short key: err = %v, want ErrBadKey", err)
	}
}
