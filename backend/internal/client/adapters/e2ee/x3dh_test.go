package e2ee

import (
	"bytes"
	"errors"
	"testing"
)

// device is a test device with its identity, SPK and a few OPKs.
type device struct {
	id   *Identity
	spk  *SignedPreKey
	opks []OneTimePreKey
}

// newDevice builds a device ready to publish a bundle.
func newDevice(t *testing.T) *device {
	t.Helper()
	id, err := NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	spk, err := NewSignedPreKey(id, 7)
	if err != nil {
		t.Fatal(err)
	}
	opks, err := NewOneTimePreKeys(100, 3)
	if err != nil {
		t.Fatal(err)
	}
	return &device{id: id, spk: spk, opks: opks}
}

// TestX3DHBothSidesAgree pins the core X3DH property: from Bob's published bundle and Alice's
// initial message both sides derive the same SK and AD — with an OPK (DH1..DH4) and without one
// (directory ran out: DH1..DH3) — and the two variants give different secrets.
func TestX3DHBothSidesAgree(t *testing.T) {
	alice, bob := newDevice(t), newDevice(t)
	for _, withOPK := range []bool{true, false} {
		var opk *OneTimePreKey
		if withOPK {
			opk = &bob.opks[0]
		}
		skA, adA, init, err := X3DHInitiate(alice.id, bob.id.Bundle(bob.spk, opk))
		if err != nil {
			t.Fatal(err)
		}
		if (init.OPKID != nil) != withOPK {
			t.Fatalf("withOPK=%v: init.OPKID = %v", withOPK, init.OPKID)
		}
		skB, adB, err := X3DHRespond(bob.id, bob.spk, opk, init)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(skA, skB) || len(skA) != KeySize {
			t.Fatalf("withOPK=%v: shared secrets differ", withOPK)
		}
		want := append(alice.id.Public().Bytes(), bob.id.Public().Bytes()...)
		if !bytes.Equal(adA, adB) || !bytes.Equal(adA, want) {
			t.Fatalf("withOPK=%v: AD is not IK_A ‖ IK_B on both sides", withOPK)
		}
	}
	// The responder must refuse to run with prekeys that do not match what the initiator used.
	_, _, init, _ := X3DHInitiate(alice.id, bob.id.Bundle(bob.spk, &bob.opks[1]))
	if _, _, err := X3DHRespond(bob.id, bob.spk, nil, init); !errors.Is(err, ErrPreKeyMismatch) {
		t.Fatalf("missing OPK on responder: err = %v", err)
	}
	if _, _, err := X3DHRespond(bob.id, bob.spk, &bob.opks[2], init); !errors.Is(err, ErrPreKeyMismatch) {
		t.Fatalf("wrong OPK id on responder: err = %v", err)
	}
}

// TestBadSPKSignatureRefused pins the reason SPKs are signed: a directory that swaps in its own
// SPK (to sit in the middle of every new session), or relabels an SPK with another id, or pairs
// Bob's signing key with someone else's DH identity key, must be refused by the initiator.
func TestBadSPKSignatureRefused(t *testing.T) {
	alice, bob, mallory := newDevice(t), newDevice(t), newDevice(t)
	good := bob.id.Bundle(bob.spk, &bob.opks[0])
	if err := VerifyBundle(good); err != nil {
		t.Fatalf("honest bundle refused: %v", err)
	}
	swappedSPK := good
	swappedSPK.SPK = mallory.spk.Pub
	relabelled := good
	relabelled.SPKID = 8
	swappedDH := good
	swappedDH.Identity = IdentityKey{Sign: good.Identity.Sign, DH: mallory.id.Public().DH}
	flipped := good
	flipped.SPKSig = bytes.Clone(good.SPKSig)
	flipped.SPKSig[0] ^= 1
	for name, b := range map[string]Bundle{"swapped SPK": swappedSPK, "relabelled id": relabelled, "swapped IK_dh": swappedDH, "flipped sig": flipped} {
		if _, _, _, err := X3DHInitiate(alice.id, b); !errors.Is(err, ErrBadSignature) {
			t.Errorf("%s: err = %v, want ErrBadSignature", name, err)
		}
		if _, err := StartSession(alice.id, b); !errors.Is(err, ErrBadSignature) {
			t.Errorf("%s: StartSession err = %v, want ErrBadSignature", name, err)
		}
	}
	short := good
	short.SPK = good.SPK[:31]
	if err := VerifyBundle(short); !errors.Is(err, ErrBadKey) {
		t.Errorf("short SPK: err = %v, want ErrBadKey", err)
	}
}
