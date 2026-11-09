package e2ee

import (
	"testing"
	"unicode"
)

// identityKeys returns the canonical identity key bytes of n fresh devices.
func identityKeys(t *testing.T, n int) [][]byte {
	t.Helper()
	out := make([][]byte, n)
	for i := range out {
		id, err := NewIdentity()
		if err != nil {
			t.Fatal(err)
		}
		out[i] = id.Public().Bytes()
	}
	return out
}

// TestSafetyNumberSymmetric pins that alice and bob, each computing "me vs. them", see the SAME
// 60 digits (otherwise comparing them out of band is useless), that the device order the
// directory returns does not matter, and that it is all digits.
func TestSafetyNumberSymmetric(t *testing.T) {
	alice, bob := identityKeys(t, 2), identityKeys(t, 3)
	ab := SafetyNumber("alice", alice, "bob", bob)
	ba := SafetyNumber("bob", bob, "alice", alice)
	if ab != ba {
		t.Fatalf("not symmetric:\n%s\n%s", ab, ba)
	}
	if len(ab) != 60 {
		t.Fatalf("len = %d, want 60", len(ab))
	}
	for _, r := range ab {
		if !unicode.IsDigit(r) {
			t.Fatalf("non-digit in %q", ab)
		}
	}
	reordered := [][]byte{bob[2], bob[0], bob[1]}
	if SafetyNumber("alice", alice, "bob", reordered) != ab {
		t.Fatal("device order changed the safety number")
	}
	if &reordered[0][0] != &bob[2][0] {
		t.Fatal("SafetyNumber reordered the caller's slice")
	}
	if SafetyNumber("alice", alice, "carol", bob) == ab {
		t.Fatal("a different user id gave the same number")
	}
}

// TestNewDeviceChangesSafetyNumber pins the ghost-device defence (E2EE.md §5 E6): if the
// directory adds a device to bob — even one bob really linked — the number alice sees changes,
// so a pinned number exposes it.
func TestNewDeviceChangesSafetyNumber(t *testing.T) {
	alice, bob := identityKeys(t, 1), identityKeys(t, 1)
	before := SafetyNumber("alice", alice, "bob", bob)
	ghost := identityKeys(t, 1)[0]
	after := SafetyNumber("alice", alice, "bob", append(bob, ghost))
	if before == after {
		t.Fatal("adding a device to bob did not change the safety number")
	}
	if SafetyNumber("alice", append(alice, ghost), "bob", bob) == before {
		t.Fatal("adding a device to alice did not change the safety number")
	}
}
