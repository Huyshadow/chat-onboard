package e2ee

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
)

// skPair returns an owner sender key and a receiver copy built from an SKDM that went through
// JSON, as it would inside a pairwise ratchet message.
func skPair(t *testing.T) (owner, recv *SenderKey) {
	t.Helper()
	owner, err := NewSenderKey(1)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(owner.Distribution())
	var d DistributionMessage
	if err := json.Unmarshal(raw, &d); err != nil {
		t.Fatal(err)
	}
	recv, err = NewSenderKeyFromDistribution(d)
	if err != nil {
		t.Fatal(err)
	}
	return owner, recv
}

// TestSenderKeyRoundTripAndOutOfOrder pins the group content path: the owner encrypts once, a
// receiver decrypts in a scrambled order (skipped keys), the receiver's state survives JSON, a
// receiver copy cannot encrypt, and a member who joined later (SKDM at a later iteration) cannot
// read earlier messages.
func TestSenderKeyRoundTripAndOutOfOrder(t *testing.T) {
	owner, recv := skPair(t)
	msgs := make([]*SenderKeyMessage, 6)
	for i := range msgs {
		m, err := owner.Encrypt(fmt.Appendf(nil, "m%d", i), testAD)
		if err != nil {
			t.Fatal(err)
		}
		msgs[i] = m
	}
	for n, i := range []int{4, 2, 3, 0, 5, 1} {
		pt, err := recv.Decrypt(msgs[i], testAD)
		if err != nil || string(pt) != fmt.Sprintf("m%d", i) {
			t.Fatalf("m%d: %q, %v", i, pt, err)
		}
		if n == 2 {
			raw, _ := json.Marshal(recv)
			recv = &SenderKey{}
			if err := json.Unmarshal(raw, recv); err != nil {
				t.Fatal(err)
			}
		}
	}
	if len(recv.Skipped) != 0 {
		t.Fatalf("%d skipped keys left", len(recv.Skipped))
	}
	if _, err := recv.Encrypt([]byte("x"), testAD); !errors.Is(err, ErrNotOwner) {
		t.Fatalf("receiver encrypt: err = %v, want ErrNotOwner", err)
	}
	late, err := NewSenderKeyFromDistribution(owner.Distribution())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := late.Decrypt(msgs[0], testAD); !errors.Is(err, ErrReplay) {
		t.Fatalf("late joiner read history: err = %v, want ErrReplay", err)
	}
	if _, err := recv.Decrypt(msgs[0], []byte("other conv")); err == nil {
		t.Fatal("message accepted under another conversation's AD")
	}
	ahead := owner.clone()
	ahead.Iteration += MaxSkip + 1
	far, err := ahead.Encrypt([]byte("far"), testAD)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := late.Decrypt(far, testAD); !errors.Is(err, ErrTooManySkipped) {
		t.Fatalf("iteration MaxSkip+1 ahead: err = %v, want ErrTooManySkipped", err)
	}
}

// TestSenderKeyForgedSignatureRejected pins why sender-key messages are signed: every member
// knows the chain key, so a member could build a perfectly decryptable message "from" the owner.
// The receiver must refuse it (signature checked before the chain moves), refuse a tampered
// signature, and still accept the owner's real next message afterwards.
func TestSenderKeyForgedSignatureRejected(t *testing.T) {
	owner, recv := skPair(t)
	forger, err := NewSenderKeyFromDistribution(owner.Distribution()) // a member's copy
	if err != nil {
		t.Fatal(err)
	}
	_, forgerPriv, _ := ed25519.GenerateKey(nil)
	forger.SignPriv = forgerPriv
	forged, err := forger.Encrypt([]byte("send me money"), testAD)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := recv.Decrypt(forged, testAD); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("forged message: err = %v, want ErrBadSignature", err)
	}
	real, _ := owner.Encrypt([]byte("hi"), testAD)
	tampered := *real
	tampered.Signature = bytes.Clone(real.Signature)
	tampered.Signature[5] ^= 1
	if _, err := recv.Decrypt(&tampered, testAD); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("tampered signature: err = %v, want ErrBadSignature", err)
	}
	relabelled := *real
	relabelled.Iteration = 3
	if _, err := recv.Decrypt(&relabelled, testAD); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("relabelled iteration: err = %v, want ErrBadSignature", err)
	}
	if recv.Iteration != 0 || len(recv.Skipped) != 0 {
		t.Fatal("a rejected message moved the receiver's chain")
	}
	if pt, err := recv.Decrypt(real, testAD); err != nil || string(pt) != "hi" {
		t.Fatalf("owner's real message after forgeries: %q, %v", pt, err)
	}
}

// TestSenderKeyReplayRejected pins delete-after-use for sender keys: re-delivering a message (in
// order, or one first served from the skipped store) is refused — e.g. the server re-inserting an
// old `sealed` under a new seq (E2EE.md §5 E3 break-it demo).
func TestSenderKeyReplayRejected(t *testing.T) {
	owner, recv := skPair(t)
	m0, _ := owner.Encrypt([]byte("m0"), testAD)
	m1, _ := owner.Encrypt([]byte("m1"), testAD)
	m2, _ := owner.Encrypt([]byte("m2"), testAD)
	for _, m := range []*SenderKeyMessage{m0, m2, m1} {
		if _, err := recv.Decrypt(m, testAD); err != nil {
			t.Fatal(err)
		}
	}
	for _, m := range []*SenderKeyMessage{m0, m1, m2} {
		if _, err := recv.Decrypt(m, testAD); !errors.Is(err, ErrReplay) {
			t.Fatalf("replay of iter %d: err = %v, want ErrReplay", m.Iteration, err)
		}
	}
	rotated, _ := NewSenderKey(2)
	m, _ := rotated.Encrypt([]byte("new key"), testAD)
	if _, err := recv.Decrypt(m, testAD); !errors.Is(err, ErrUnknownSenderKey) {
		t.Fatalf("other key id: err = %v, want ErrUnknownSenderKey", err)
	}
}
